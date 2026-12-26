import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const CONSUMED_BODY_METHODS = new Set(['json', 'text', 'arrayBuffer', 'blob', 'formData', 'bytes']);
const STREAM_CONSUME_METHODS = new Set(['pipeTo', 'pipeThrough']);
const READER_CONSUME_METHODS = new Set(['read', 'cancel']);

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

function isFunctionNode(node: ESTree.Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function isClassNode(node: ESTree.Node): boolean {
  return node.type === 'ClassDeclaration' || node.type === 'ClassExpression';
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

function resolveDeclaredVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference,
  declarator: ESTree.VariableDeclarator,
  name: string
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(name);
    if (
      variable !== undefined &&
      variable.defs.some(definition => definition.node === declarator)
    ) {
      return variable;
    }
    scope = scope.upper;
  }
  return null;
}

// Recognize direct fetch calls and logical/conditional callees such as
// `(githubFetch ?? fetch)(...)` that select one. Fetch-named wrappers without a
// direct fetch branch (for example domain loaders or injected transport helpers)
// are intentionally out of scope because they cannot be distinguished from
// ordinary resource loaders by syntax alone.
function isFetchCallee(expression: ESTree.Expression): boolean {
  const callee = unwrap(expression);
  if (callee.type === 'Identifier') return callee.name === 'fetch';
  if (callee.type === 'MemberExpression') {
    return memberPropertyName(callee) === 'fetch';
  }
  if (callee.type === 'LogicalExpression') {
    return isFetchCallee(callee.left) || isFetchCallee(callee.right);
  }
  if (callee.type === 'ConditionalExpression') {
    return isFetchCallee(callee.consequent) || isFetchCallee(callee.alternate);
  }
  if (callee.type === 'SequenceExpression') {
    const last = callee.expressions[callee.expressions.length - 1];
    return last !== undefined && isFetchCallee(last);
  }
  return false;
}

function isAwaitedFetchExpression(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'AwaitExpression') return false;
  const called = unwrap(target.argument);
  if (called.type !== 'CallExpression') return false;
  return isFetchCallee(called.callee);
}

type AnalysisContext = {
  readonly sourceCode: SourceCode;
  readonly variable: Variable;
  readonly name: string;
  readonly targetNode: ESTree.Node;
  readonly readerVariables: Set<Variable>;
  readonly suppression: { depth: number };
  readonly caughtThrows: { depth: number };
  readonly throwTracking: { active: boolean; hit: boolean };
  readonly report: (node: ESTree.Node) => void;
};

function isResponseIdentifier(expression: ESTree.Expression, context: AnalysisContext): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier' || target.name !== context.name) return false;
  const variable = resolveVariable(context.sourceCode, target as ESTree.IdentifierReference);
  return variable === context.variable;
}

function isResponseBodyMember(expression: ESTree.Expression, context: AnalysisContext): boolean {
  const target = unwrap(expression);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'body') return false;
  return isResponseIdentifier(target.object as ESTree.Expression, context);
}

function isResponseValue(expression: ESTree.Expression, context: AnalysisContext): boolean {
  return isResponseIdentifier(expression, context) || isResponseBodyMember(expression, context);
}

function isGetReaderCall(call: ESTree.CallExpression, context: AnalysisContext): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== 'getReader') return false;
  return isResponseBodyMember(callee.object as ESTree.Expression, context);
}

function isBodyCancelCall(call: ESTree.CallExpression, context: AnalysisContext): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== 'cancel') return false;
  return isResponseBodyMember(callee.object as ESTree.Expression, context);
}

function isBodyConsumeCall(call: ESTree.CallExpression, context: AnalysisContext): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return false;
  const method = memberPropertyName(callee);
  if (method === null || !CONSUMED_BODY_METHODS.has(method)) return false;
  return isResponseIdentifier(callee.object as ESTree.Expression, context);
}

function isBodyStreamConsumeCall(call: ESTree.CallExpression, context: AnalysisContext): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return false;
  const method = memberPropertyName(callee);
  if (method === null || !STREAM_CONSUME_METHODS.has(method)) return false;
  return isResponseBodyMember(callee.object as ESTree.Expression, context);
}

function isReaderReference(expression: ESTree.Expression, context: AnalysisContext): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    const variable = resolveVariable(context.sourceCode, target as ESTree.IdentifierReference);
    return variable !== null && context.readerVariables.has(variable);
  }
  return target.type === 'CallExpression' && isGetReaderCall(target, context);
}

function isReaderHandlingCall(call: ESTree.CallExpression, context: AnalysisContext): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return false;
  const method = memberPropertyName(callee);
  if (method === null || !READER_CONSUME_METHODS.has(method)) return false;
  return isReaderReference(callee.object as ESTree.Expression, context);
}

function argumentPassesResponse(
  argument: ESTree.Expression | ESTree.SpreadElement,
  context: AnalysisContext
): boolean {
  if (argument.type === 'SpreadElement') {
    return argumentPassesResponse(argument.argument, context);
  }
  const target = unwrap(argument);
  if (isResponseValue(target, context)) return true;
  if (target.type === 'ConditionalExpression') {
    return (
      argumentPassesResponse(target.consequent, context) &&
      argumentPassesResponse(target.alternate, context)
    );
  }
  if (target.type === 'LogicalExpression') {
    return (
      argumentPassesResponse(target.left, context) && argumentPassesResponse(target.right, context)
    );
  }
  if (target.type === 'SequenceExpression') {
    const last = target.expressions[target.expressions.length - 1];
    return last !== undefined && argumentPassesResponse(last, context);
  }
  if (target.type === 'AwaitExpression') {
    return argumentPassesResponse(target.argument, context);
  }
  return false;
}

function callHandlesResponse(call: ESTree.CallExpression, context: AnalysisContext): boolean {
  if (
    isBodyCancelCall(call, context) ||
    isBodyConsumeCall(call, context) ||
    isBodyStreamConsumeCall(call, context) ||
    isReaderHandlingCall(call, context)
  ) {
    return true;
  }
  return call.arguments.some(argument => argumentPassesResponse(argument, context));
}

/**
 * Whether evaluating the node handles the response body on every path.
 * Conditional branches require both sides and logical right-hand sides only
 * run conditionally, so neither can make a subtree safe on its own.
 */
function nodeHandlesResponse(
  node: ESTree.Node,
  context: AnalysisContext,
  seen: Set<object>
): boolean {
  if (isFunctionNode(node) || isClassNode(node) || seen.has(node)) return false;
  seen.add(node);

  if (node.type === 'CallExpression' && callHandlesResponse(node, context)) return true;

  switch (node.type) {
    case 'ParenthesizedExpression':
    case 'ChainExpression':
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      return nodeHandlesResponse(
        (node as { expression: ESTree.Expression }).expression,
        context,
        seen
      );
    case 'ConditionalExpression': {
      const conditional = node as ESTree.ConditionalExpression;
      return (
        nodeHandlesResponse(conditional.consequent, context, seen) &&
        nodeHandlesResponse(conditional.alternate, context, seen)
      );
    }
    case 'LogicalExpression': {
      const logical = node as ESTree.LogicalExpression;
      if (nodeHandlesResponse(logical.left, context, seen)) return true;
      if (logical.operator === '&&' && isResponseValue(logical.left, context)) {
        return nodeHandlesResponse(logical.right, context, seen);
      }
      return false;
    }
    case 'SequenceExpression': {
      const sequence = node as ESTree.SequenceExpression;
      return sequence.expressions.some(expression =>
        nodeHandlesResponse(expression, context, seen)
      );
    }
    case 'AssignmentExpression': {
      const assignment = node as ESTree.AssignmentExpression;
      return nodeHandlesResponse(assignment.right, context, seen);
    }
  }

  const keys = context.sourceCode.visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item) && nodeHandlesResponse(item, context, seen)) return true;
      }
      continue;
    }
    if (isNode(child) && nodeHandlesResponse(child, context, seen)) return true;
  }
  return false;
}

function expressionHandlesResponse(
  expression: ESTree.Expression,
  context: AnalysisContext
): boolean {
  const target = unwrap(expression);
  if (target.type === 'FunctionExpression' || target.type === 'ArrowFunctionExpression') {
    return false;
  }
  return nodeHandlesResponse(target, context, new Set());
}

function nodeContainsTarget(
  node: ESTree.Node,
  context: AnalysisContext,
  seen: Set<object> = new Set()
): boolean {
  if (node === context.targetNode) return true;
  if (isFunctionNode(node) || isClassNode(node) || seen.has(node)) return false;
  seen.add(node);
  const keys = context.sourceCode.visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item) && nodeContainsTarget(item, context, seen)) return true;
      }
      continue;
    }
    if (isNode(child) && nodeContainsTarget(child, context, seen)) return true;
  }
  return false;
}

function registerReaderDeclaration(
  declarator: ESTree.VariableDeclarator,
  context: AnalysisContext
): void {
  if (declarator.init === null || declarator.id.type !== 'Identifier') return;
  const init = unwrap(declarator.init);
  if (init.type !== 'CallExpression' || !isGetReaderCall(init, context)) return;
  const identifier = declarator.id as ESTree.IdentifierReference;
  const variable =
    resolveDeclaredVariable(context.sourceCode, identifier, declarator, declarator.id.name) ??
    resolveVariable(context.sourceCode, identifier);
  if (variable !== null) context.readerVariables.add(variable);
}

function registerReaderAssignment(expression: ESTree.Expression, context: AnalysisContext): void {
  const target = unwrap(expression);
  if (target.type !== 'AssignmentExpression' || target.operator !== '=') return;
  if (target.left.type !== 'Identifier') return;
  const right = unwrap(target.right);
  if (right.type !== 'CallExpression' || !isGetReaderCall(right, context)) return;
  const variable = resolveVariable(context.sourceCode, target.left as ESTree.IdentifierReference);
  if (variable !== null) context.readerVariables.add(variable);
}

function expressionReturnsResponse(
  expression: ESTree.Expression,
  context: AnalysisContext
): boolean {
  const target = unwrap(expression);
  if (isResponseValue(target, context)) return true;
  if (target.type === 'AwaitExpression') {
    return expressionReturnsResponse(target.argument, context);
  }
  if (target.type === 'ConditionalExpression') {
    return (
      expressionReturnsResponse(target.consequent, context) &&
      expressionReturnsResponse(target.alternate, context)
    );
  }
  if (target.type === 'LogicalExpression') {
    if (target.operator === '&&') {
      return (
        expressionReturnsResponse(target.left, context) &&
        expressionReturnsResponse(target.right, context)
      );
    }
    // `response.body ?? fallback` returns the body when it exists and only
    // reaches the fallback when the body is absent, so returning the left
    // response value is always safe. A non-response left value can leak.
    if (expressionReturnsResponse(target.left, context)) return true;
    if (isNullishLiteral(target.left)) return expressionReturnsResponse(target.right, context);
    return false;
  }
  if (target.type === 'SequenceExpression') {
    const last = target.expressions[target.expressions.length - 1];
    return last !== undefined && expressionReturnsResponse(last, context);
  }
  return false;
}

function exitHandlesResponse(
  argument: ESTree.Expression | null,
  context: AnalysisContext
): boolean {
  if (argument === null) return false;
  if (expressionHandlesResponse(argument, context)) return true;
  return expressionReturnsResponse(argument, context);
}

function isNullishLiteral(node: ESTree.Expression): boolean {
  const target = unwrap(node);
  if (target.type === 'Literal') return target.value === null;
  return target.type === 'Identifier' && target.name === 'undefined';
}

type BodyPresence = 'present' | 'absent' | 'unknown';

function negatePresence(presence: BodyPresence): BodyPresence {
  if (presence === 'present') return 'absent';
  if (presence === 'absent') return 'present';
  return 'unknown';
}

function conditionBodyPresence(
  condition: ESTree.Expression,
  context: AnalysisContext
): BodyPresence {
  const target = unwrap(condition);
  if (isResponseBodyMember(target, context)) return 'present';
  if (target.type === 'UnaryExpression' && target.operator === '!') {
    return negatePresence(conditionBodyPresence(target.argument, context));
  }
  if (target.type === 'BinaryExpression') {
    if (
      target.operator === '==' ||
      target.operator === '===' ||
      target.operator === '!=' ||
      target.operator === '!=='
    ) {
      const left = target.left as ESTree.Expression;
      const right = target.right as ESTree.Expression;
      if (
        (isResponseBodyMember(left, context) && isNullishLiteral(right)) ||
        (isResponseBodyMember(right, context) && isNullishLiteral(left))
      ) {
        return target.operator === '==' || target.operator === '===' ? 'absent' : 'present';
      }
    }
    return 'unknown';
  }
  if (target.type === 'LogicalExpression') {
    const left = conditionBodyPresence(target.left, context);
    const right = conditionBodyPresence(target.right, context);
    if (target.operator === '&&') {
      // A truthy `&&` implies both operands are truthy, while a falsy `&&`
      // only proves absence when both operands' falsy paths prove it.
      if (left === 'absent' || right === 'absent') return 'absent';
      if (left === 'present' && right === 'present') return 'present';
      return 'unknown';
    }
    if (target.operator === '||') {
      // A truthy `||` requires both operands to prove absence; a falsy `||`
      // proves both operands are falsy, so either side is enough.
      if (left === 'absent' && right === 'absent') return 'absent';
      if (left === 'present' || right === 'present') return 'present';
      return 'unknown';
    }
  }
  return 'unknown';
}

type FlowResult = {
  readonly unhandled: boolean;
  readonly fallsThrough: boolean;
  readonly breakUnhandled: boolean | null;
};

function mergeBreak(first: boolean | null, second: boolean | null): boolean | null {
  if (first === null) return second;
  if (second === null) return first;
  return first || second;
}

function mergeBranches(first: FlowResult, second: FlowResult): FlowResult {
  return {
    unhandled:
      (first.fallsThrough ? first.unhandled : false) ||
      (second.fallsThrough ? second.unhandled : false),
    fallsThrough: first.fallsThrough || second.fallsThrough,
    breakUnhandled: mergeBreak(first.breakUnhandled, second.breakUnhandled),
  };
}

function analyzeBlock(
  statements: readonly ESTree.Statement[],
  unhandled: boolean,
  context: AnalysisContext
): FlowResult {
  let currentUnhandled = unhandled;
  let fallsThrough = true;
  let breakUnhandled: boolean | null = null;
  for (const statement of statements) {
    if (!fallsThrough) break;
    const result = analyzeStatement(statement, currentUnhandled, context);
    currentUnhandled = result.unhandled;
    fallsThrough = result.fallsThrough;
    breakUnhandled = mergeBreak(breakUnhandled, result.breakUnhandled);
  }
  return { unhandled: currentUnhandled, fallsThrough, breakUnhandled };
}

function stripAwait(expression: ESTree.Expression): ESTree.Expression {
  let current = unwrap(expression);
  while (current.type === 'AwaitExpression') {
    current = unwrap(current.argument);
  }
  return current;
}

function isNarrowBestEffortTry(
  statements: readonly ESTree.Statement[],
  context: AnalysisContext
): boolean {
  if (statements.length !== 1) return false;
  const statement = statements[0];
  if (statement === undefined || statement.type !== 'ExpressionStatement') return false;
  const target = stripAwait(statement.expression);
  if (target.type !== 'CallExpression') return false;
  if (
    !isBodyCancelCall(target, context) &&
    !isBodyConsumeCall(target, context) &&
    !isBodyStreamConsumeCall(target, context)
  ) {
    return false;
  }
  // The best-effort exception handling only covers failures from the handling
  // call itself, not arguments that can throw before it runs.
  return target.arguments.every(argument => !nodeMayThrow(argument, context.sourceCode));
}

function expressionMayThrowWhileUnhandled(
  expression: ESTree.Expression,
  context: AnalysisContext
): boolean {
  const target = unwrap(expression);
  if (!expressionHandlesResponse(target, context)) {
    return nodeMayThrow(target, context.sourceCode);
  }
  switch (target.type) {
    case 'SequenceExpression': {
      for (const subExpression of target.expressions) {
        if (expressionMayThrowWhileUnhandled(subExpression, context)) return true;
        if (expressionHandlesResponse(subExpression, context)) return false;
      }
      return false;
    }
    case 'ConditionalExpression':
      return (
        nodeMayThrow(target.test, context.sourceCode) ||
        expressionMayThrowWhileUnhandled(target.consequent, context) ||
        expressionMayThrowWhileUnhandled(target.alternate, context)
      );
    case 'LogicalExpression': {
      if (expressionHandlesResponse(target.left, context)) {
        return expressionMayThrowWhileUnhandled(target.left, context);
      }
      return (
        nodeMayThrow(target.left, context.sourceCode) ||
        expressionMayThrowWhileUnhandled(target.right, context)
      );
    }
    case 'AwaitExpression':
      return expressionMayThrowWhileUnhandled(target.argument, context);
    case 'AssignmentExpression':
      return expressionMayThrowWhileUnhandled(target.right, context);
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      const calleeMayThrow =
        callee.type === 'MemberExpression'
          ? expressionMayThrowWhileUnhandled(unwrap(callee.object as ESTree.Expression), context) ||
            (callee.computed && nodeMayThrow(callee.property, context.sourceCode))
          : callee.type !== 'Identifier' && nodeMayThrow(callee, context.sourceCode);
      if (calleeMayThrow) return true;
      return target.arguments.some(argument =>
        expressionMayThrowWhileUnhandled(
          argument.type === 'SpreadElement' ? argument.argument : argument,
          context
        )
      );
    }
    default:
      return false;
  }
}

function nodeMayThrow(node: ESTree.Node, sourceCode: SourceCode): boolean {
  if (isFunctionNode(node) || isClassNode(node)) return false;
  switch (node.type) {
    case 'CallExpression':
    case 'NewExpression':
    case 'AwaitExpression':
    case 'ImportExpression':
      return true;
    default:
      break;
  }
  const keys = sourceCode.visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item) && nodeMayThrow(item, sourceCode)) return true;
      }
      continue;
    }
    if (isNode(child) && nodeMayThrow(child, sourceCode)) return true;
  }
  return false;
}

function computeCatchStart(
  statements: readonly ESTree.Statement[],
  unhandled: boolean,
  context: AnalysisContext
): boolean {
  if (isNarrowBestEffortTry(statements, context)) return false;
  let state = unhandled;
  let threwUnhandled = false;
  const previousTracking = {
    active: context.throwTracking.active,
    hit: context.throwTracking.hit,
  };
  context.throwTracking.active = true;
  context.throwTracking.hit = false;
  context.suppression.depth++;
  try {
    for (const statement of statements) {
      const result = analyzeStatement(statement, state, context);
      if (!result.fallsThrough) return context.throwTracking.hit;
      state = result.unhandled;
    }
    threwUnhandled = context.throwTracking.hit;
  } finally {
    context.suppression.depth--;
    context.throwTracking.active = previousTracking.active;
    context.throwTracking.hit = previousTracking.hit;
  }
  return threwUnhandled;
}

function blockAlwaysFallsThrough(
  statements: readonly ESTree.Statement[],
  context: AnalysisContext
): boolean {
  for (const statement of statements) {
    if (!statementAlwaysFallsThrough(statement, context)) return false;
  }
  return true;
}

function statementAlwaysFallsThrough(node: ESTree.Node, context: AnalysisContext): boolean {
  switch (node.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return false;
    case 'BlockStatement':
      return blockAlwaysFallsThrough((node as ESTree.BlockStatement).body, context);
    case 'LabeledStatement':
      return statementAlwaysFallsThrough((node as ESTree.LabeledStatement).body, context);
    case 'IfStatement': {
      const statement = node as ESTree.IfStatement;
      if (statement.alternate === null) return true;
      return (
        statementAlwaysFallsThrough(statement.consequent, context) ||
        statementAlwaysFallsThrough(statement.alternate, context)
      );
    }
    case 'TryStatement': {
      const statement = node as ESTree.TryStatement;
      if (
        statement.finalizer !== null &&
        !statementAlwaysFallsThrough(statement.finalizer, context)
      ) {
        return false;
      }
      const blockFalls = statementAlwaysFallsThrough(statement.block, context);
      const handlerFalls =
        statement.handler !== null && statementAlwaysFallsThrough(statement.handler.body, context);
      return blockFalls || handlerFalls;
    }
    default:
      return true;
  }
}

function blockAlwaysHandles(
  statements: readonly ESTree.Statement[],
  context: AnalysisContext
): boolean {
  for (const statement of statements) {
    if (statementAlwaysHandles(statement, context)) return true;
    if (!statementAlwaysFallsThrough(statement, context)) return false;
  }
  return false;
}

function statementAlwaysHandles(node: ESTree.Node, context: AnalysisContext): boolean {
  switch (node.type) {
    case 'BlockStatement':
      return blockAlwaysHandles((node as ESTree.BlockStatement).body, context);
    case 'ExpressionStatement':
      return expressionHandlesResponse((node as ESTree.ExpressionStatement).expression, context);
    case 'VariableDeclaration': {
      const declaration = node as ESTree.VariableDeclaration;
      return declaration.declarations.some(
        declarator =>
          declarator.init !== null && expressionHandlesResponse(declarator.init, context)
      );
    }
    case 'IfStatement': {
      const statement = node as ESTree.IfStatement;
      if (expressionHandlesResponse(statement.test, context)) return true;
      if (statement.alternate === null) return false;
      return (
        statementAlwaysHandles(statement.consequent, context) &&
        statementAlwaysHandles(statement.alternate, context)
      );
    }
    case 'TryStatement': {
      const statement = node as ESTree.TryStatement;
      if (statement.finalizer !== null && statementAlwaysHandles(statement.finalizer, context)) {
        return true;
      }
      if (statement.handler === null) return statementAlwaysHandles(statement.block, context);
      if (isNarrowBestEffortTry(statement.block.body, context)) return true;
      return (
        statementAlwaysHandles(statement.block, context) &&
        statementAlwaysHandles(statement.handler.body, context)
      );
    }
    case 'ReturnStatement':
    case 'ThrowStatement': {
      const statement = node as ESTree.ReturnStatement | ESTree.ThrowStatement;
      return statement.argument !== null && exitHandlesResponse(statement.argument, context);
    }
    case 'LabeledStatement':
      return statementAlwaysHandles((node as ESTree.LabeledStatement).body, context);
    default:
      return false;
  }
}

function analyzeBlockWithoutThrowTracking(
  statements: readonly ESTree.Statement[],
  unhandled: boolean,
  context: AnalysisContext
): FlowResult {
  if (!context.throwTracking.active) return analyzeBlock(statements, unhandled, context);
  const previous = {
    active: context.throwTracking.active,
    hit: context.throwTracking.hit,
  };
  context.throwTracking.active = false;
  try {
    return analyzeBlock(statements, unhandled, context);
  } finally {
    context.throwTracking.active = previous.active;
    context.throwTracking.hit = previous.hit;
  }
}

function analyzeTryStatement(
  node: ESTree.TryStatement,
  unhandled: boolean,
  context: AnalysisContext
): FlowResult {
  const finalizerHandles =
    node.finalizer !== null && blockAlwaysHandles(node.finalizer.body, context);
  if (finalizerHandles && node.finalizer !== null) {
    context.suppression.depth++;
    try {
      analyzeBlockWithoutThrowTracking(node.block.body, unhandled, context);
      if (node.handler !== null) {
        analyzeBlockWithoutThrowTracking(node.handler.body.body, false, context);
      }
      const finalizerResult = analyzeBlockWithoutThrowTracking(node.finalizer.body, false, context);
      return {
        unhandled: false,
        fallsThrough: finalizerResult.fallsThrough,
        breakUnhandled: finalizerResult.breakUnhandled,
      };
    } finally {
      context.suppression.depth--;
    }
  }

  let tryResult: FlowResult;
  if (node.handler === null) {
    tryResult = analyzeBlock(node.block.body, unhandled, context);
  } else {
    context.caughtThrows.depth++;
    try {
      tryResult = analyzeBlockWithoutThrowTracking(node.block.body, unhandled, context);
    } finally {
      context.caughtThrows.depth--;
    }
  }
  let merged = tryResult;
  if (node.handler !== null) {
    const catchStart = computeCatchStart(node.block.body, unhandled, context);
    const catchResult = analyzeBlock(node.handler.body.body, catchStart, context);
    merged = mergeBranches(tryResult, catchResult);
  }
  if (node.finalizer === null) return merged;

  const finalizerResult = analyzeBlock(node.finalizer.body, merged.unhandled, context);
  return {
    unhandled: finalizerResult.unhandled,
    fallsThrough: merged.fallsThrough ? finalizerResult.fallsThrough : false,
    breakUnhandled:
      finalizerResult.breakUnhandled ??
      (finalizerResult.fallsThrough ? merged.breakUnhandled : null),
  };
}

function analyzeSwitchStatement(
  node: ESTree.SwitchStatement,
  unhandled: boolean,
  context: AnalysisContext
): FlowResult {
  let base = unhandled;
  if (nodeContainsTarget(node.discriminant, context)) base = true;
  if (expressionHandlesResponse(node.discriminant, context)) base = false;

  const hasDefault = node.cases.some(switchCase => switchCase.test === null);
  let fallthrough: boolean | null = null;
  let afterReachable = false;
  let afterUnhandled = false;
  for (const switchCase of node.cases) {
    const entry = base || (fallthrough ?? false);
    const result = analyzeBlock(switchCase.consequent, entry, context);
    if (result.breakUnhandled !== null) {
      afterReachable = true;
      afterUnhandled = afterUnhandled || result.breakUnhandled;
    }
    fallthrough = result.fallsThrough ? result.unhandled : null;
  }
  if (fallthrough !== null) {
    afterReachable = true;
    afterUnhandled = afterUnhandled || fallthrough;
  }
  if (!hasDefault) {
    afterReachable = true;
    afterUnhandled = afterUnhandled || base;
  }
  return { unhandled: afterUnhandled, fallsThrough: afterReachable, breakUnhandled: null };
}

function analyzeStatement(
  node: ESTree.Node,
  unhandled: boolean,
  context: AnalysisContext
): FlowResult {
  switch (node.type) {
    case 'BlockStatement':
      return analyzeBlock((node as ESTree.BlockStatement).body, unhandled, context);
    case 'ExpressionStatement': {
      const expression = (node as ESTree.ExpressionStatement).expression;
      if (
        context.throwTracking.active &&
        unhandled &&
        expressionMayThrowWhileUnhandled(expression, context)
      ) {
        context.throwTracking.hit = true;
      }
      let current = unhandled;
      registerReaderAssignment(expression, context);
      if (nodeContainsTarget(expression, context)) current = true;
      if (expressionHandlesResponse(expression, context)) current = false;
      return { unhandled: current, fallsThrough: true, breakUnhandled: null };
    }
    case 'VariableDeclaration': {
      const declaration = node as ESTree.VariableDeclaration;
      let current = unhandled;
      for (const declarator of declaration.declarations) {
        if (declarator.init !== null) {
          if (
            context.throwTracking.active &&
            current &&
            declarator !== context.targetNode &&
            expressionMayThrowWhileUnhandled(declarator.init, context)
          ) {
            context.throwTracking.hit = true;
          }
          registerReaderDeclaration(declarator, context);
          if (declarator === context.targetNode || nodeContainsTarget(declarator.init, context)) {
            current = true;
          } else if (expressionHandlesResponse(declarator.init, context)) {
            current = false;
          }
        }
      }
      return { unhandled: current, fallsThrough: true, breakUnhandled: null };
    }
    case 'ReturnStatement':
    case 'ThrowStatement': {
      const argument = (node as ESTree.ReturnStatement | ESTree.ThrowStatement).argument;
      const argumentHandlesResponse = exitHandlesResponse(argument, context);
      if (
        context.throwTracking.active &&
        unhandled &&
        !argumentHandlesResponse &&
        (node.type === 'ThrowStatement' ||
          (argument !== null && nodeMayThrow(argument, context.sourceCode)))
      ) {
        context.throwTracking.hit = true;
      }
      if (unhandled && !argumentHandlesResponse) {
        if (node.type !== 'ThrowStatement' || context.caughtThrows.depth === 0) {
          context.report(node);
        }
      }
      return { unhandled, fallsThrough: false, breakUnhandled: null };
    }
    case 'IfStatement': {
      const statement = node as ESTree.IfStatement;
      if (
        context.throwTracking.active &&
        unhandled &&
        expressionMayThrowWhileUnhandled(statement.test, context)
      ) {
        context.throwTracking.hit = true;
      }
      let base = unhandled;
      if (nodeContainsTarget(statement.test, context)) base = true;
      if (expressionHandlesResponse(statement.test, context)) base = false;
      const presence = conditionBodyPresence(statement.test, context);
      const consequent = analyzeStatement(
        statement.consequent,
        presence === 'absent' ? false : base,
        context
      );
      const alternate =
        statement.alternate !== null
          ? analyzeStatement(statement.alternate, presence === 'present' ? false : base, context)
          : { unhandled: base, fallsThrough: true, breakUnhandled: null };
      return mergeBranches(consequent, alternate);
    }
    case 'TryStatement':
      return analyzeTryStatement(node as ESTree.TryStatement, unhandled, context);
    case 'LabeledStatement':
      return analyzeStatement((node as ESTree.LabeledStatement).body, unhandled, context);
    case 'WhileStatement': {
      const statement = node as ESTree.WhileStatement;
      if (
        context.throwTracking.active &&
        unhandled &&
        expressionMayThrowWhileUnhandled(statement.test, context)
      ) {
        context.throwTracking.hit = true;
      }
      let afterTest = unhandled;
      if (nodeContainsTarget(statement.test, context)) afterTest = true;
      const testHandled = expressionHandlesResponse(statement.test, context);
      if (testHandled) afterTest = false;
      const bodyResult = analyzeStatement(statement.body, afterTest, context);
      const normalExit =
        afterTest || (bodyResult.fallsThrough && !testHandled ? bodyResult.unhandled : false);
      const after = normalExit || (bodyResult.breakUnhandled ?? false);
      return { unhandled: after, fallsThrough: true, breakUnhandled: null };
    }
    case 'DoWhileStatement': {
      const statement = node as ESTree.DoWhileStatement;
      const bodyResult = analyzeStatement(statement.body, unhandled, context);
      const testHandled = expressionHandlesResponse(statement.test, context);
      let conditionExit = false;
      if (bodyResult.fallsThrough) {
        let afterBody = bodyResult.unhandled;
        if (nodeContainsTarget(statement.test, context)) afterBody = true;
        if (testHandled) afterBody = false;
        if (
          context.throwTracking.active &&
          afterBody &&
          !testHandled &&
          nodeMayThrow(statement.test, context.sourceCode)
        ) {
          context.throwTracking.hit = true;
        }
        conditionExit = afterBody;
      }
      const after = conditionExit || (bodyResult.breakUnhandled ?? false);
      const fallsThrough = bodyResult.fallsThrough || bodyResult.breakUnhandled !== null;
      return { unhandled: after, fallsThrough, breakUnhandled: null };
    }
    case 'ForStatement': {
      const statement = node as ESTree.ForStatement;
      let state = unhandled;
      if (statement.init !== null) {
        if (statement.init.type === 'VariableDeclaration') {
          const initResult = analyzeStatement(statement.init, state, context);
          state = initResult.unhandled;
        } else {
          if (
            context.throwTracking.active &&
            state &&
            expressionMayThrowWhileUnhandled(statement.init, context)
          ) {
            context.throwTracking.hit = true;
          }
          if (nodeContainsTarget(statement.init, context)) state = true;
          if (expressionHandlesResponse(statement.init, context)) state = false;
        }
      }
      let afterTest = state;
      let testHandled = false;
      if (statement.test !== null) {
        if (
          context.throwTracking.active &&
          state &&
          expressionMayThrowWhileUnhandled(statement.test, context)
        ) {
          context.throwTracking.hit = true;
        }
        if (nodeContainsTarget(statement.test, context)) afterTest = true;
        testHandled = expressionHandlesResponse(statement.test, context);
        if (testHandled) afterTest = false;
      }
      const bodyResult = analyzeStatement(statement.body, afterTest, context);
      let updateHandled = false;
      let stateAfterUpdate = bodyResult.unhandled;
      if (statement.update !== null) {
        if (
          context.throwTracking.active &&
          bodyResult.fallsThrough &&
          stateAfterUpdate &&
          expressionMayThrowWhileUnhandled(statement.update, context)
        ) {
          context.throwTracking.hit = true;
        }
        if (nodeContainsTarget(statement.update, context)) stateAfterUpdate = true;
        updateHandled = expressionHandlesResponse(statement.update, context);
        if (updateHandled) stateAfterUpdate = false;
      }
      let normalExit = false;
      if (statement.test !== null) {
        normalExit = testHandled
          ? false
          : state || (bodyResult.fallsThrough ? stateAfterUpdate : false);
      }
      const after = normalExit || (bodyResult.breakUnhandled ?? false);
      const fallsThrough = statement.test !== null || bodyResult.breakUnhandled !== null;
      return { unhandled: after, fallsThrough, breakUnhandled: null };
    }
    case 'ForInStatement':
    case 'ForOfStatement': {
      const statement = node as ESTree.ForInStatement | ESTree.ForOfStatement;
      if (
        context.throwTracking.active &&
        unhandled &&
        expressionMayThrowWhileUnhandled(statement.right, context)
      ) {
        context.throwTracking.hit = true;
      }
      let state = unhandled;
      const isAsyncBodyIteration =
        node.type === 'ForOfStatement' &&
        (node as { await?: boolean }).await === true &&
        isResponseBodyMember(statement.right, context);
      if (isAsyncBodyIteration) {
        state = false;
      } else {
        if (nodeContainsTarget(statement.right, context)) state = true;
        if (expressionHandlesResponse(statement.right, context)) state = false;
      }
      const bodyResult = analyzeStatement(statement.body, state, context);
      const normalExit = state || (bodyResult.fallsThrough ? bodyResult.unhandled : false);
      const after = normalExit || (bodyResult.breakUnhandled ?? false);
      return { unhandled: after, fallsThrough: true, breakUnhandled: null };
    }
    case 'SwitchStatement': {
      const statement = node as ESTree.SwitchStatement;
      if (
        context.throwTracking.active &&
        unhandled &&
        expressionMayThrowWhileUnhandled(statement.discriminant, context)
      ) {
        context.throwTracking.hit = true;
      }
      return analyzeSwitchStatement(statement, unhandled, context);
    }
    case 'BreakStatement':
      return { unhandled, fallsThrough: false, breakUnhandled: unhandled };
    case 'ContinueStatement':
      return { unhandled, fallsThrough: false, breakUnhandled: null };
    case 'FunctionDeclaration':
    case 'ClassDeclaration':
      return { unhandled, fallsThrough: true, breakUnhandled: null };
    default:
      return { unhandled, fallsThrough: true, breakUnhandled: null };
  }
}

function analyzeBinding(
  targetNode: ESTree.Node,
  variable: Variable,
  name: string,
  sourceCode: SourceCode,
  report: (node: ESTree.Node) => void
): void {
  let enclosing: ESTree.Node | null = targetNode.parent;
  while (enclosing != null && !isFunctionNode(enclosing) && enclosing.type !== 'Program') {
    enclosing = enclosing.parent;
  }
  if (enclosing === null) return;

  let statements: readonly ESTree.Statement[];
  if (enclosing.type === 'Program') {
    statements = (enclosing as ESTree.Program).body;
  } else {
    const body = (enclosing as { body?: ESTree.Node }).body;
    if (body === undefined || body.type !== 'BlockStatement') return;
    statements = (body as ESTree.BlockStatement).body;
  }

  const suppression = { depth: 0 };
  const context: AnalysisContext = {
    sourceCode,
    variable,
    name,
    targetNode,
    readerVariables: new Set(),
    suppression,
    caughtThrows: { depth: 0 },
    throwTracking: { active: false, hit: false },
    report: node => {
      if (suppression.depth === 0) report(node);
    },
  };

  analyzeBlock(statements, false, context);
}

function analyzeDeclarator(
  declarator: ESTree.VariableDeclarator,
  sourceCode: SourceCode,
  report: (node: ESTree.Node) => void
): void {
  if (declarator.init === null || declarator.id.type !== 'Identifier') return;
  if (!isAwaitedFetchExpression(declarator.init)) return;

  const identifier = declarator.id as ESTree.IdentifierReference;
  const variable =
    resolveDeclaredVariable(sourceCode, identifier, declarator, declarator.id.name) ??
    resolveVariable(sourceCode, identifier);
  if (variable === null) return;

  analyzeBinding(declarator, variable, declarator.id.name, sourceCode, report);
}

function analyzeAssignment(
  assignment: ESTree.AssignmentExpression,
  sourceCode: SourceCode,
  report: (node: ESTree.Node) => void
): void {
  if (assignment.operator !== '=' || assignment.left.type !== 'Identifier') return;
  if (!isAwaitedFetchExpression(assignment.right)) return;

  const variable = resolveVariable(sourceCode, assignment.left as ESTree.IdentifierReference);
  if (variable === null) return;

  analyzeBinding(assignment, variable, assignment.left.name, sourceCode, report);
}

/**
 * Require every early exit after storing an awaited fetch response to cancel,
 * consume, or pass along `response.body` so the streamed body is not leaked.
 */
export const requireBodyCancelOnEarlyExitRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require early return/throw branches after an awaited fetch response to cancel, consume, or pass along response.body.',
    },
    messages: {
      requireBodyCancelOnEarlyExit:
        'This early exit leaves the fetch response body unread. Cancel response.body (for example `await response.body?.cancel()`), consume it, or return the response before exiting.',
    },
  },
  createOnce(context) {
    const reported = new WeakSet<ESTree.Node>();
    const report = (node: ESTree.Node) => {
      if (reported.has(node)) return;
      reported.add(node);
      context.report({ node, messageId: 'requireBodyCancelOnEarlyExit' });
    };
    return {
      VariableDeclaration(node) {
        for (const declarator of node.declarations) {
          analyzeDeclarator(declarator, context.sourceCode, report);
        }
      },
      AssignmentExpression(node) {
        analyzeAssignment(node, context.sourceCode, report);
      },
    };
  },
});
