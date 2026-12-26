import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const CONSUMED_BODY_METHODS = new Set(['json', 'text', 'arrayBuffer', 'blob', 'formData', 'bytes']);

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

function isAwaitedFetchExpression(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'AwaitExpression') return false;
  const called = unwrap(target.argument);
  if (called.type !== 'CallExpression') return false;
  const callee = unwrap(called.callee);
  if (callee.type === 'Identifier') return callee.name === 'fetch';
  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier' &&
    callee.property.name === 'fetch'
  );
}

type AnalysisContext = {
  readonly sourceCode: SourceCode;
  readonly variable: Variable;
  readonly name: string;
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
      argumentPassesResponse(target.consequent, context) ||
      argumentPassesResponse(target.alternate, context)
    );
  }
  if (target.type === 'LogicalExpression') {
    return (
      argumentPassesResponse(target.left, context) || argumentPassesResponse(target.right, context)
    );
  }
  if (target.type === 'SequenceExpression') {
    return target.expressions.some(expression => argumentPassesResponse(expression, context));
  }
  if (target.type === 'AwaitExpression') {
    return argumentPassesResponse(target.argument, context);
  }
  return false;
}

function callHandlesResponse(call: ESTree.CallExpression, context: AnalysisContext): boolean {
  if (isBodyCancelCall(call, context) || isBodyConsumeCall(call, context)) return true;
  return call.arguments.some(argument => argumentPassesResponse(argument, context));
}

function expressionHandlesResponse(
  expression: ESTree.Expression,
  context: AnalysisContext,
  seen: Set<object> = new Set()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'FunctionExpression' || target.type === 'ArrowFunctionExpression') {
    return false;
  }
  return nodeContainsResponseHandling(target, context, seen);
}

function nodeContainsResponseHandling(
  node: ESTree.Node,
  context: AnalysisContext,
  seen: Set<object> = new Set()
): boolean {
  if (isFunctionNode(node) || isClassNode(node) || seen.has(node)) return false;
  seen.add(node);
  if (node.type === 'CallExpression' && callHandlesResponse(node, context)) return true;
  const keys = context.sourceCode.visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item) && nodeContainsResponseHandling(item, context, seen)) return true;
      }
      continue;
    }
    if (isNode(child) && nodeContainsResponseHandling(child, context, seen)) return true;
  }
  return false;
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
    if (target.operator === '&&') return false;
    return (
      expressionReturnsResponse(target.left, context) ||
      expressionReturnsResponse(target.right, context)
    );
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
  if (target.type === 'LogicalExpression' && target.operator === '&&') {
    const left = conditionBodyPresence(target.left, context);
    if (left === 'absent') return 'absent';
    if (left === 'present') return conditionBodyPresence(target.right, context);
  }
  return 'unknown';
}

type FlowResult = {
  readonly safe: boolean;
  readonly fallsThrough: boolean;
};

function mergeBranches(first: FlowResult, second: FlowResult): FlowResult {
  const fallsThrough = first.fallsThrough || second.fallsThrough;
  if (first.fallsThrough && second.fallsThrough) {
    return { safe: first.safe && second.safe, fallsThrough };
  }
  if (first.fallsThrough) return { safe: first.safe, fallsThrough };
  if (second.fallsThrough) return { safe: second.safe, fallsThrough };
  return { safe: first.safe && second.safe, fallsThrough };
}

function analyzeBlock(
  statements: readonly ESTree.Statement[],
  safe: boolean,
  context: AnalysisContext
): FlowResult {
  let currentSafe = safe;
  let fallsThrough = true;
  for (const statement of statements) {
    if (!fallsThrough) break;
    const result = analyzeStatement(statement, currentSafe, context);
    currentSafe = result.safe;
    fallsThrough = result.fallsThrough;
  }
  return { safe: currentSafe, fallsThrough };
}

function analyzeTryStatement(
  node: ESTree.TryStatement,
  safe: boolean,
  context: AnalysisContext
): FlowResult {
  const finallyHandles = node.finalizer
    ? nodeContainsResponseHandling(node.finalizer, context)
    : false;
  if (finallyHandles) {
    analyzeBlock(node.block.body, true, context);
    if (node.handler) analyzeBlock(node.handler.body.body, true, context);
    return { safe: true, fallsThrough: true };
  }

  const tryResult = analyzeBlock(node.block.body, safe, context);
  if (node.handler) {
    const catchStartSafe = safe || tryResult.safe;
    const catchResult = analyzeBlock(node.handler.body.body, catchStartSafe, context);
    const merged = mergeBranches(tryResult, catchResult);
    // A best-effort `try { await response.body?.cancel(); } catch {}` leaves
    // the body handled on the normal path; keep that path safe even when the
    // catch branch did nothing.
    return {
      safe: tryResult.fallsThrough && tryResult.safe ? true : merged.safe,
      fallsThrough: merged.fallsThrough,
    };
  }
  return tryResult;
}

function analyzeStatement(node: ESTree.Node, safe: boolean, context: AnalysisContext): FlowResult {
  switch (node.type) {
    case 'BlockStatement':
      return analyzeBlock(node.body, safe, context);
    case 'ExpressionStatement': {
      const handled = expressionHandlesResponse(node.expression, context);
      return { safe: safe || handled, fallsThrough: true };
    }
    case 'VariableDeclaration': {
      let handled = false;
      for (const declaration of node.declarations) {
        if (declaration.init !== null && expressionHandlesResponse(declaration.init, context)) {
          handled = true;
          break;
        }
      }
      return { safe: safe || handled, fallsThrough: true };
    }
    case 'ReturnStatement':
    case 'ThrowStatement': {
      const argument = node.argument;
      if (!safe && !exitHandlesResponse(argument, context)) {
        context.report(node);
      }
      return { safe, fallsThrough: false };
    }
    case 'IfStatement': {
      const testHandled = expressionHandlesResponse(node.test, context);
      const presence = conditionBodyPresence(node.test, context);
      const baseSafe = safe || testHandled;
      const consequent = analyzeStatement(
        node.consequent,
        baseSafe || presence === 'absent',
        context
      );
      const alternate = node.alternate
        ? analyzeStatement(node.alternate, baseSafe || presence === 'present', context)
        : { safe: baseSafe, fallsThrough: true };
      return mergeBranches(consequent, alternate);
    }
    case 'TryStatement':
      return analyzeTryStatement(node, safe, context);
    case 'LabeledStatement':
      return analyzeStatement(node.body, safe, context);
    case 'WhileStatement':
    case 'DoWhileStatement': {
      const testHandled = expressionHandlesResponse(node.test, context);
      analyzeStatement(node.body, safe || testHandled, context);
      return { safe, fallsThrough: true };
    }
    case 'ForStatement': {
      let loopSafe = safe;
      if (node.init && node.init.type === 'VariableDeclaration') {
        analyzeStatement(node.init, loopSafe, context);
        for (const declaration of node.init.declarations) {
          if (declaration.init !== null && expressionHandlesResponse(declaration.init, context)) {
            loopSafe = true;
          }
        }
      } else if (node.init && expressionHandlesResponse(node.init, context)) {
        loopSafe = true;
      }
      if (node.test && expressionHandlesResponse(node.test, context)) loopSafe = true;
      if (node.update && expressionHandlesResponse(node.update, context)) loopSafe = true;
      analyzeStatement(node.body, loopSafe, context);
      return { safe, fallsThrough: true };
    }
    case 'ForInStatement':
    case 'ForOfStatement': {
      let loopSafe = safe;
      if (expressionHandlesResponse(node.right, context)) {
        loopSafe = true;
      }
      analyzeStatement(node.body, loopSafe, context);
      return { safe, fallsThrough: true };
    }
    case 'SwitchStatement': {
      if (expressionHandlesResponse(node.discriminant, context)) {
        for (const switchCase of node.cases) {
          analyzeBlock(switchCase.consequent, true, context);
        }
        return { safe: true, fallsThrough: true };
      }
      for (const switchCase of node.cases) {
        analyzeBlock(switchCase.consequent, safe, context);
      }
      return { safe, fallsThrough: true };
    }
    case 'FunctionDeclaration':
    case 'ClassDeclaration':
      return { safe, fallsThrough: true };
    default:
      return { safe, fallsThrough: true };
  }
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

  // Find the statement containing the declaration so analysis starts at the
  // next statement in the same block; earlier statements cannot reference it.
  let statement: ESTree.Node = declarator;
  while (
    statement.parent != null &&
    !isFunctionNode(statement.parent) &&
    statement.parent.type !== 'Program'
  ) {
    if (statement.parent.type === 'BlockStatement') break;
    statement = statement.parent;
  }
  const container = statement.parent;
  if (container == null) return;
  if (container.type !== 'BlockStatement' && container.type !== 'Program') return;
  const body = container.body as readonly ESTree.Statement[];
  const index = body.indexOf(statement as ESTree.Statement);
  if (index < 0) return;

  const context: AnalysisContext = {
    sourceCode,
    variable,
    name: declarator.id.name,
    report,
  };

  // A finally block that cancels the body covers every exit inside its try.
  for (let ancestor = declarator.parent; ancestor != null; ancestor = ancestor.parent) {
    if (isFunctionNode(ancestor)) break;
    if (
      ancestor.type === 'TryStatement' &&
      ancestor.finalizer != null &&
      nodeContainsResponseHandling(ancestor.finalizer, context)
    ) {
      return;
    }
  }

  analyzeBlock(body.slice(index + 1), false, context);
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
    const report = (node: ESTree.Node) => {
      context.report({ node, messageId: 'requireBodyCancelOnEarlyExit' });
    };
    return {
      VariableDeclaration(node) {
        for (const declarator of node.declarations) {
          analyzeDeclarator(declarator, context.sourceCode, report);
        }
      },
    };
  },
});
