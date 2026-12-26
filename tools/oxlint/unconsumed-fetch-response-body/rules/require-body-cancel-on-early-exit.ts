import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const CONSUMED_BODY_METHODS = new Set(['json', 'text', 'arrayBuffer', 'blob', 'formData', 'bytes']);
const STREAM_CONSUME_METHODS = new Set(['pipeTo', 'pipeThrough']);
const READER_CONSUME_METHODS = new Set(['read', 'cancel']);

function unwrapNode(node: ESTree.Node): ESTree.Node {
  let current = node;
  for (;;) {
    switch (current.type) {
      case 'ParenthesizedExpression':
      case 'ChainExpression':
        current = (current as { expression: ESTree.Node }).expression;
        continue;
      case 'TSAsExpression':
      case 'TSTypeAssertion':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
        current = (current as { expression: ESTree.Node }).expression;
        continue;
      default:
        return current;
    }
  }
}

function unwrap(expression: ESTree.Expression): ESTree.Expression {
  return unwrapNode(expression) as ESTree.Expression;
}

function isOptionalMember(member: ESTree.MemberExpression): boolean {
  return (member as { optional?: boolean }).optional === true;
}

function isOptionalCall(call: ESTree.CallExpression): boolean {
  return (call as { optional?: boolean }).optional === true;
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
    if (target.operator === '&&') {
      return (
        argumentPassesResponse(target.left, context) &&
        argumentPassesResponse(target.right, context)
      );
    }
    // `response.body ?? fallback` and `response.body || fallback` pass the
    // body whenever it exists and only use the fallback when it is absent.
    if (argumentPassesResponse(target.left, context)) return true;
    if (isNullishLiteral(target.left)) {
      return argumentPassesResponse(target.right, context);
    }
    return false;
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

type ExpressionFlow = {
  readonly unhandled: boolean;
  readonly threwUnhandled: boolean;
};

type OptionalGuardState = 'none' | 'safe' | 'unsafe';

function mergeOptionalGuardState(
  first: OptionalGuardState,
  second: OptionalGuardState
): OptionalGuardState {
  if (first === 'unsafe' || second === 'unsafe') return 'unsafe';
  if (first === 'safe' || second === 'safe') return 'safe';
  return 'none';
}

function optionalGuardState(node: ESTree.Node, context: AnalysisContext): OptionalGuardState {
  const target = unwrapNode(node);
  if (target.type === 'MemberExpression') {
    const member = target as ESTree.MemberExpression;
    const objectState = optionalGuardState(member.object, context);
    const selfState: OptionalGuardState = isOptionalMember(member)
      ? isResponseValue(member.object as ESTree.Expression, context)
        ? 'safe'
        : 'unsafe'
      : 'none';
    return mergeOptionalGuardState(objectState, selfState);
  }
  if (target.type === 'CallExpression') {
    const call = target as ESTree.CallExpression;
    const calleeState = optionalGuardState(call.callee, context);
    const selfState: OptionalGuardState = isOptionalCall(call)
      ? isResponseValue(call.callee, context)
        ? 'safe'
        : 'unsafe'
      : 'none';
    return mergeOptionalGuardState(calleeState, selfState);
  }
  return 'none';
}

/**
 * Evaluate an expression in JavaScript evaluation order, tracking whether the
 * response body is still unhandled on normal completion and whether evaluation
 * can throw while the body is unhandled.
 */
function evaluateNodeFlow(
  node: ESTree.Node,
  unhandled: boolean,
  context: AnalysisContext
): ExpressionFlow {
  if (isFunctionNode(node) || isClassNode(node)) {
    return { unhandled, threwUnhandled: false };
  }

  switch (node.type) {
    case 'ParenthesizedExpression':
    case 'ChainExpression':
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      return evaluateNodeFlow((node as { expression: ESTree.Node }).expression, unhandled, context);
    case 'Identifier':
    case 'Literal':
    case 'ThisExpression':
    case 'Super':
    case 'MetaProperty':
    case 'PrivateIdentifier':
    case 'TemplateElement':
    case 'EmptyStatement':
    case 'DebuggerStatement':
      return { unhandled, threwUnhandled: false };
    case 'SequenceExpression': {
      const sequence = node as ESTree.SequenceExpression;
      let state = unhandled;
      let threw = false;
      for (const expression of sequence.expressions) {
        const flow = evaluateNodeFlow(expression, state, context);
        threw = threw || flow.threwUnhandled;
        state = flow.unhandled;
      }
      return { unhandled: state, threwUnhandled: threw };
    }
    case 'ConditionalExpression': {
      const conditional = node as ESTree.ConditionalExpression;
      const testFlow = evaluateNodeFlow(conditional.test, unhandled, context);
      const consequentFlow = evaluateNodeFlow(conditional.consequent, testFlow.unhandled, context);
      const alternateFlow = evaluateNodeFlow(conditional.alternate, testFlow.unhandled, context);
      return {
        unhandled: consequentFlow.unhandled || alternateFlow.unhandled,
        threwUnhandled:
          testFlow.threwUnhandled || consequentFlow.threwUnhandled || alternateFlow.threwUnhandled,
      };
    }
    case 'LogicalExpression': {
      const logical = node as ESTree.LogicalExpression;
      const leftFlow = evaluateNodeFlow(logical.left, unhandled, context);
      const skipUnhandled =
        logical.operator === '&&' && isResponseValue(logical.left, context)
          ? false
          : leftFlow.unhandled;
      const rightFlow = evaluateNodeFlow(logical.right, leftFlow.unhandled, context);
      return {
        unhandled: skipUnhandled || rightFlow.unhandled,
        threwUnhandled: leftFlow.threwUnhandled || rightFlow.threwUnhandled,
      };
    }
    case 'AssignmentExpression': {
      const assignment = node as ESTree.AssignmentExpression;
      const leftFlow = evaluateNodeFlow(assignment.left, unhandled, context);
      const rightFlow = evaluateNodeFlow(assignment.right, leftFlow.unhandled, context);
      const isLogical =
        assignment.operator === '&&=' ||
        assignment.operator === '||=' ||
        assignment.operator === '??=';
      const unhandledAfter = isLogical
        ? leftFlow.unhandled || rightFlow.unhandled
        : rightFlow.unhandled;
      return {
        unhandled: node === context.targetNode ? true : unhandledAfter,
        threwUnhandled: leftFlow.threwUnhandled || rightFlow.threwUnhandled,
      };
    }
    case 'AwaitExpression': {
      const argumentFlow = evaluateNodeFlow(
        (node as ESTree.AwaitExpression).argument,
        unhandled,
        context
      );
      return {
        unhandled: argumentFlow.unhandled,
        threwUnhandled: argumentFlow.threwUnhandled || argumentFlow.unhandled,
      };
    }
    case 'UnaryExpression':
      return evaluateNodeFlow((node as ESTree.UnaryExpression).argument, unhandled, context);
    case 'UpdateExpression':
      return evaluateNodeFlow((node as ESTree.UpdateExpression).argument, unhandled, context);
    case 'SpreadElement':
      return evaluateNodeFlow((node as ESTree.SpreadElement).argument, unhandled, context);
    case 'YieldExpression': {
      const yieldExpression = node as ESTree.YieldExpression;
      if (yieldExpression.argument === null) {
        return { unhandled, threwUnhandled: false };
      }
      return evaluateNodeFlow(yieldExpression.argument, unhandled, context);
    }
    case 'Property': {
      const property = node as ESTree.Property;
      let state = unhandled;
      let threw = false;
      if (property.computed) {
        const keyFlow = evaluateNodeFlow(property.key, state, context);
        threw = threw || keyFlow.threwUnhandled;
        state = keyFlow.unhandled;
      }
      const valueFlow = evaluateNodeFlow(property.value, state, context);
      return {
        unhandled: valueFlow.unhandled,
        threwUnhandled: threw || valueFlow.threwUnhandled,
      };
    }
    case 'BinaryExpression': {
      const binary = node as ESTree.BinaryExpression;
      const leftFlow = evaluateNodeFlow(binary.left, unhandled, context);
      const rightFlow = evaluateNodeFlow(binary.right, leftFlow.unhandled, context);
      return {
        unhandled: rightFlow.unhandled,
        threwUnhandled: leftFlow.threwUnhandled || rightFlow.threwUnhandled,
      };
    }
    case 'TemplateLiteral': {
      const template = node as ESTree.TemplateLiteral;
      let state = unhandled;
      let threw = false;
      for (const expression of template.expressions) {
        const flow = evaluateNodeFlow(expression, state, context);
        threw = threw || flow.threwUnhandled;
        state = flow.unhandled;
      }
      return { unhandled: state, threwUnhandled: threw };
    }
    case 'TaggedTemplateExpression': {
      const tagged = node as ESTree.TaggedTemplateExpression;
      const tagFlow = evaluateNodeFlow(tagged.tag, unhandled, context);
      const templateFlow = evaluateNodeFlow(tagged.quasi, tagFlow.unhandled, context);
      return {
        unhandled: templateFlow.unhandled,
        threwUnhandled:
          tagFlow.threwUnhandled || templateFlow.threwUnhandled || templateFlow.unhandled,
      };
    }
    case 'ArrayExpression': {
      const array = node as ESTree.ArrayExpression;
      let state = unhandled;
      let threw = false;
      for (const element of array.elements) {
        if (element === null) continue;
        const flow = evaluateNodeFlow(element, state, context);
        threw = threw || flow.threwUnhandled;
        state = flow.unhandled;
      }
      return { unhandled: state, threwUnhandled: threw };
    }
    case 'ObjectExpression': {
      const object = node as ESTree.ObjectExpression;
      let state = unhandled;
      let threw = false;
      for (const property of object.properties) {
        const flow = evaluateNodeFlow(property, state, context);
        threw = threw || flow.threwUnhandled;
        state = flow.unhandled;
      }
      return { unhandled: state, threwUnhandled: threw };
    }
    case 'MemberExpression': {
      const member = node as ESTree.MemberExpression;
      const objectFlow = evaluateNodeFlow(member.object, unhandled, context);
      const guardState: OptionalGuardState = isOptionalMember(member)
        ? isResponseValue(member.object as ESTree.Expression, context)
          ? 'safe'
          : 'unsafe'
        : 'none';
      let propertyFlow: ExpressionFlow = {
        unhandled: objectFlow.unhandled,
        threwUnhandled: false,
      };
      if (member.computed) {
        propertyFlow = evaluateNodeFlow(member.property, objectFlow.unhandled, context);
      }
      const threwUnhandled = objectFlow.threwUnhandled || propertyFlow.threwUnhandled;
      if (guardState === 'none') {
        return { unhandled: propertyFlow.unhandled, threwUnhandled };
      }
      const skipUnhandled = guardState === 'safe' ? false : objectFlow.unhandled;
      return { unhandled: skipUnhandled || propertyFlow.unhandled, threwUnhandled };
    }
    case 'CallExpression': {
      const call = node as ESTree.CallExpression;
      const calleeFlow = evaluateNodeFlow(call.callee, unhandled, context);
      let guardState = optionalGuardState(call.callee, context);
      if (isOptionalCall(call)) {
        const selfState: OptionalGuardState = isResponseValue(call.callee, context)
          ? 'safe'
          : 'unsafe';
        guardState = mergeOptionalGuardState(guardState, selfState);
      }
      let argsState = calleeFlow.unhandled;
      let argsThrew = false;
      for (const argument of call.arguments) {
        const argumentFlow = evaluateNodeFlow(argument, argsState, context);
        argsThrew = argsThrew || argumentFlow.threwUnhandled;
        argsState = argumentFlow.unhandled;
      }
      const handles = callHandlesResponse(call, context);
      const continueUnhandled = handles ? false : argsState;
      const threwUnhandled = calleeFlow.threwUnhandled || argsThrew || (!handles && argsState);
      if (guardState === 'none') {
        return { unhandled: continueUnhandled, threwUnhandled };
      }
      const skipUnhandled = guardState === 'safe' ? false : calleeFlow.unhandled;
      return {
        unhandled: skipUnhandled || continueUnhandled,
        threwUnhandled,
      };
    }
    case 'NewExpression': {
      const newExpression = node as ESTree.NewExpression;
      const calleeFlow = evaluateNodeFlow(newExpression.callee, unhandled, context);
      let state = calleeFlow.unhandled;
      let threw = calleeFlow.threwUnhandled;
      for (const argument of newExpression.arguments) {
        const flow = evaluateNodeFlow(argument, state, context);
        threw = threw || flow.threwUnhandled;
        state = flow.unhandled;
      }
      return { unhandled: state, threwUnhandled: threw || state };
    }
    case 'ImportExpression': {
      const importExpression = node as unknown as { source: ESTree.Node };
      const sourceFlow = evaluateNodeFlow(importExpression.source, unhandled, context);
      return {
        unhandled: sourceFlow.unhandled,
        threwUnhandled: sourceFlow.threwUnhandled || sourceFlow.unhandled,
      };
    }
    default: {
      const keys = context.sourceCode.visitorKeys[node.type] ?? [];
      const record = node as unknown as Record<string, unknown>;
      let state = unhandled;
      let threw = false;
      for (const key of keys) {
        const child = record[key];
        const items = Array.isArray(child) ? child : [child];
        for (const item of items) {
          if (!isNode(item)) continue;
          const flow = evaluateNodeFlow(item, state, context);
          threw = threw || flow.threwUnhandled;
          state = flow.unhandled;
        }
      }
      return { unhandled: state, threwUnhandled: threw };
    }
  }
}

function expressionHandlesResponse(
  expression: ESTree.Expression,
  context: AnalysisContext
): boolean {
  const target = unwrap(expression);
  if (target.type === 'FunctionExpression' || target.type === 'ArrowFunctionExpression') {
    return false;
  }
  return !evaluateNodeFlow(target, true, context).unhandled;
}

function expressionAlwaysHandlesWithoutThrow(
  expression: ESTree.Expression,
  context: AnalysisContext
): boolean {
  const flow = evaluateNodeFlow(unwrap(expression), true, context);
  return !flow.unhandled && !flow.threwUnhandled;
}

function expressionMayThrowWhileUnhandled(
  expression: ESTree.Expression,
  context: AnalysisContext
): boolean {
  return evaluateNodeFlow(unwrap(expression), true, context).threwUnhandled;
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
  if (target.type !== 'AssignmentExpression') return;
  if (target.left.type !== 'Identifier') return;
  const variable = resolveVariable(context.sourceCode, target.left as ESTree.IdentifierReference);
  if (variable === null) return;
  const right = unwrap(target.right);
  if (
    target.operator === '=' &&
    right.type === 'CallExpression' &&
    isGetReaderCall(right, context)
  ) {
    context.readerVariables.add(variable);
    return;
  }
  // Reassigning a reader variable to another stream's reader (or any other
  // value) means later reads/cancels no longer touch the response body.
  context.readerVariables.delete(variable);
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

type LabeledBreak = {
  readonly label: string;
  readonly unhandled: boolean;
};

type FlowResult = {
  readonly unhandled: boolean;
  readonly fallsThrough: boolean;
  readonly breakUnhandled: boolean | null;
  readonly continueUnhandled?: boolean;
  readonly labeledBreaks?: readonly LabeledBreak[];
};

function mergeBreak(first: boolean | null, second: boolean | null): boolean | null {
  if (first === null) return second;
  if (second === null) return first;
  return first || second;
}

function mergeContinue(
  first: boolean | undefined,
  second: boolean | undefined
): boolean | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return first || second;
}

function mergeLabeledBreaks(
  first: readonly LabeledBreak[] | undefined,
  second: readonly LabeledBreak[] | undefined
): readonly LabeledBreak[] | undefined {
  if (first === undefined || first.length === 0) return second;
  if (second === undefined || second.length === 0) return first;
  const merged = new Map<string, boolean>();
  for (const entry of first) {
    merged.set(entry.label, (merged.get(entry.label) ?? false) || entry.unhandled);
  }
  for (const entry of second) {
    merged.set(entry.label, (merged.get(entry.label) ?? false) || entry.unhandled);
  }
  return [...merged.entries()].map(([label, unhandled]) => ({ label, unhandled }));
}

function mergeBranches(first: FlowResult, second: FlowResult): FlowResult {
  return {
    unhandled:
      (first.fallsThrough ? first.unhandled : false) ||
      (second.fallsThrough ? second.unhandled : false),
    fallsThrough: first.fallsThrough || second.fallsThrough,
    breakUnhandled: mergeBreak(first.breakUnhandled, second.breakUnhandled),
    continueUnhandled: mergeContinue(first.continueUnhandled, second.continueUnhandled),
    labeledBreaks: mergeLabeledBreaks(first.labeledBreaks, second.labeledBreaks),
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
  let continueUnhandled: boolean | undefined;
  let labeledBreaks: readonly LabeledBreak[] | undefined;
  for (const statement of statements) {
    if (!fallsThrough) break;
    const result = analyzeStatement(statement, currentUnhandled, context);
    currentUnhandled = result.unhandled;
    fallsThrough = result.fallsThrough;
    breakUnhandled = mergeBreak(breakUnhandled, result.breakUnhandled);
    continueUnhandled = mergeContinue(continueUnhandled, result.continueUnhandled);
    labeledBreaks = mergeLabeledBreaks(labeledBreaks, result.labeledBreaks);
  }
  return {
    unhandled: currentUnhandled,
    fallsThrough,
    breakUnhandled,
    continueUnhandled,
    labeledBreaks,
  };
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
      const consequentFalls = statementAlwaysFallsThrough(statement.consequent, context);
      if (statement.alternate === null) return consequentFalls;
      return consequentFalls && statementAlwaysFallsThrough(statement.alternate, context);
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
      if (statement.handler === null) return blockFalls;
      return blockFalls && statementAlwaysFallsThrough(statement.handler.body, context);
    }
    default:
      return true;
  }
}

function statementMayThrow(node: ESTree.Node, context: AnalysisContext): boolean {
  switch (node.type) {
    case 'ExpressionStatement':
      return nodeMayThrow((node as ESTree.ExpressionStatement).expression, context.sourceCode);
    case 'VariableDeclaration':
      return (node as ESTree.VariableDeclaration).declarations.some(
        declarator => declarator.init !== null && nodeMayThrow(declarator.init, context.sourceCode)
      );
    case 'BlockStatement':
      return (node as ESTree.BlockStatement).body.some(statement =>
        statementMayThrow(statement, context)
      );
    case 'IfStatement': {
      const statement = node as ESTree.IfStatement;
      return (
        nodeMayThrow(statement.test, context.sourceCode) ||
        statementMayThrow(statement.consequent, context) ||
        (statement.alternate !== null && statementMayThrow(statement.alternate, context))
      );
    }
    case 'LabeledStatement':
      return statementMayThrow((node as ESTree.LabeledStatement).body, context);
    case 'TryStatement': {
      const statement = node as ESTree.TryStatement;
      const finalizerThrows =
        statement.finalizer !== null && statementMayThrow(statement.finalizer, context);
      if (statement.handler === null) {
        return statementMayThrow(statement.block, context) || finalizerThrows;
      }
      return statementMayThrow(statement.handler.body, context) || finalizerThrows;
    }
    case 'ReturnStatement': {
      const argument = (node as ESTree.ReturnStatement).argument;
      return argument !== null && nodeMayThrow(argument, context.sourceCode);
    }
    case 'ThrowStatement':
      return true;
    case 'SwitchStatement': {
      const statement = node as ESTree.SwitchStatement;
      return (
        nodeMayThrow(statement.discriminant, context.sourceCode) ||
        statement.cases.some(
          switchCase =>
            (switchCase.test !== null && nodeMayThrow(switchCase.test, context.sourceCode)) ||
            switchCase.consequent.some(child => statementMayThrow(child, context))
        )
      );
    }
    case 'WhileStatement':
    case 'DoWhileStatement': {
      const statement = node as ESTree.WhileStatement | ESTree.DoWhileStatement;
      return (
        nodeMayThrow(statement.test, context.sourceCode) ||
        statementMayThrow(statement.body, context)
      );
    }
    case 'ForStatement': {
      const statement = node as ESTree.ForStatement;
      return (
        (statement.init !== null &&
          (statement.init.type === 'VariableDeclaration'
            ? statementMayThrow(statement.init, context)
            : nodeMayThrow(statement.init, context.sourceCode))) ||
        (statement.test !== null && nodeMayThrow(statement.test, context.sourceCode)) ||
        (statement.update !== null && nodeMayThrow(statement.update, context.sourceCode)) ||
        statementMayThrow(statement.body, context)
      );
    }
    case 'ForInStatement':
    case 'ForOfStatement': {
      const statement = node as ESTree.ForInStatement | ESTree.ForOfStatement;
      return (
        nodeMayThrow(statement.right, context.sourceCode) ||
        statementMayThrow(statement.body, context)
      );
    }
    case 'FunctionDeclaration':
    case 'ClassDeclaration':
      return false;
    default:
      return nodeMayThrow(node, context.sourceCode);
  }
}

function blockAlwaysHandles(
  statements: readonly ESTree.Statement[],
  context: AnalysisContext
): boolean {
  for (const statement of statements) {
    if (statementAlwaysHandles(statement, context)) return true;
    if (!statementAlwaysFallsThrough(statement, context)) return false;
    if (statementMayThrow(statement, context)) return false;
  }
  return false;
}

function statementAlwaysHandles(node: ESTree.Node, context: AnalysisContext): boolean {
  switch (node.type) {
    case 'BlockStatement':
      return blockAlwaysHandles((node as ESTree.BlockStatement).body, context);
    case 'ExpressionStatement':
      return expressionAlwaysHandlesWithoutThrow(
        (node as ESTree.ExpressionStatement).expression,
        context
      );
    case 'VariableDeclaration': {
      const declaration = node as ESTree.VariableDeclaration;
      for (const declarator of declaration.declarations) {
        if (declarator.init === null) continue;
        if (expressionAlwaysHandlesWithoutThrow(declarator.init, context)) return true;
        if (nodeMayThrow(declarator.init, context.sourceCode)) return false;
      }
      return false;
    }
    case 'IfStatement': {
      const statement = node as ESTree.IfStatement;
      if (expressionAlwaysHandlesWithoutThrow(statement.test, context)) return true;
      if (expressionMayThrowWhileUnhandled(statement.test, context)) return false;
      const presence = conditionBodyPresence(statement.test, context);
      const consequentOk =
        presence === 'absent' || statementAlwaysHandles(statement.consequent, context);
      const alternateOk =
        presence === 'present' ||
        (statement.alternate !== null && statementAlwaysHandles(statement.alternate, context));
      return consequentOk && alternateOk;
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
      if (statement.argument === null || !exitHandlesResponse(statement.argument, context)) {
        return false;
      }
      const argumentFlow = evaluateNodeFlow(statement.argument, true, context);
      return !argumentFlow.threwUnhandled;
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
        continueUnhandled: finalizerResult.continueUnhandled,
        labeledBreaks: finalizerResult.labeledBreaks,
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
  const finalizerFallsThrough = merged.fallsThrough && finalizerResult.fallsThrough;
  return {
    unhandled: finalizerResult.unhandled,
    fallsThrough: finalizerFallsThrough,
    breakUnhandled: mergeBreak(
      finalizerResult.breakUnhandled,
      finalizerFallsThrough ? merged.breakUnhandled : null
    ),
    continueUnhandled: mergeContinue(
      finalizerResult.continueUnhandled,
      finalizerFallsThrough ? merged.continueUnhandled : undefined
    ),
    labeledBreaks: mergeLabeledBreaks(
      finalizerResult.labeledBreaks,
      finalizerFallsThrough ? merged.labeledBreaks : undefined
    ),
  };
}

function analyzeSwitchStatement(
  node: ESTree.SwitchStatement,
  unhandled: boolean,
  context: AnalysisContext
): FlowResult {
  const discriminantFlow = evaluateNodeFlow(node.discriminant, unhandled, context);
  if (context.throwTracking.active && discriminantFlow.threwUnhandled) {
    context.throwTracking.hit = true;
  }
  let state = discriminantFlow.unhandled;

  const hasDefault = node.cases.some(switchCase => switchCase.test === null);
  let fallthrough: boolean | null = null;
  let afterReachable = false;
  let afterUnhandled = false;
  let continueUnhandled: boolean | undefined;
  let labeledBreaks: readonly LabeledBreak[] | undefined;
  for (const switchCase of node.cases) {
    if (switchCase.test !== null) {
      const testFlow = evaluateNodeFlow(switchCase.test, state, context);
      if (context.throwTracking.active && testFlow.threwUnhandled) {
        context.throwTracking.hit = true;
      }
      state = testFlow.unhandled;
    }
    const entry = state || (fallthrough ?? false);
    const result = analyzeBlock(switchCase.consequent, entry, context);
    if (result.breakUnhandled !== null) {
      afterReachable = true;
      afterUnhandled = afterUnhandled || result.breakUnhandled;
    }
    continueUnhandled = mergeContinue(continueUnhandled, result.continueUnhandled);
    labeledBreaks = mergeLabeledBreaks(labeledBreaks, result.labeledBreaks);
    fallthrough = result.fallsThrough ? result.unhandled : null;
  }
  if (fallthrough !== null) {
    afterReachable = true;
    afterUnhandled = afterUnhandled || fallthrough;
  }
  if (!hasDefault) {
    afterReachable = true;
    afterUnhandled = afterUnhandled || state;
  }
  return {
    unhandled: afterUnhandled,
    fallsThrough: afterReachable,
    breakUnhandled: null,
    continueUnhandled,
    labeledBreaks,
  };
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
      registerReaderAssignment(expression, context);
      const flow = evaluateNodeFlow(expression, unhandled, context);
      if (context.throwTracking.active && flow.threwUnhandled) {
        context.throwTracking.hit = true;
      }
      return { unhandled: flow.unhandled, fallsThrough: true, breakUnhandled: null };
    }
    case 'VariableDeclaration': {
      const declaration = node as ESTree.VariableDeclaration;
      let current = unhandled;
      for (const declarator of declaration.declarations) {
        if (declarator.init === null) continue;
        registerReaderDeclaration(declarator, context);
        const flow = evaluateNodeFlow(declarator.init, current, context);
        if (context.throwTracking.active && flow.threwUnhandled) {
          context.throwTracking.hit = true;
        }
        current = declarator === context.targetNode ? true : flow.unhandled;
      }
      return { unhandled: current, fallsThrough: true, breakUnhandled: null };
    }
    case 'ReturnStatement':
    case 'ThrowStatement': {
      const statement = node as ESTree.ReturnStatement | ESTree.ThrowStatement;
      const argument = statement.argument;
      const argumentHandlesResponse = exitHandlesResponse(argument, context);
      const argumentFlow =
        argument !== null
          ? evaluateNodeFlow(argument, unhandled, context)
          : { unhandled, threwUnhandled: false };
      const throwsWhileUnhandled =
        argumentFlow.threwUnhandled ||
        (node.type === 'ThrowStatement' && argumentFlow.unhandled && !argumentHandlesResponse);
      if (context.throwTracking.active && throwsWhileUnhandled) {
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
      const testFlow = evaluateNodeFlow(statement.test, unhandled, context);
      if (context.throwTracking.active && testFlow.threwUnhandled) {
        context.throwTracking.hit = true;
      }
      const base = testFlow.unhandled;
      const presence = conditionBodyPresence(statement.test, context);
      const consequent = analyzeStatement(
        statement.consequent,
        presence === 'absent' ? false : base,
        context
      );
      const alternate =
        statement.alternate !== null
          ? analyzeStatement(statement.alternate, presence === 'present' ? false : base, context)
          : {
              unhandled: presence === 'present' ? false : base,
              fallsThrough: true,
              breakUnhandled: null,
            };
      return mergeBranches(consequent, alternate);
    }
    case 'TryStatement':
      return analyzeTryStatement(node as ESTree.TryStatement, unhandled, context);
    case 'LabeledStatement': {
      const labeled = node as ESTree.LabeledStatement;
      const result = analyzeStatement(labeled.body, unhandled, context);
      let breakUnhandled: boolean | null = null;
      let hasBreak = false;
      const remaining: LabeledBreak[] = [];
      for (const entry of result.labeledBreaks ?? []) {
        if (entry.label === labeled.label.name) {
          hasBreak = true;
          breakUnhandled = mergeBreak(breakUnhandled, entry.unhandled);
        } else {
          remaining.push(entry);
        }
      }
      const bodyFallsThrough = result.fallsThrough;
      return {
        unhandled: (bodyFallsThrough ? result.unhandled : false) || breakUnhandled === true,
        fallsThrough: bodyFallsThrough || hasBreak,
        breakUnhandled: result.breakUnhandled,
        continueUnhandled: result.continueUnhandled,
        labeledBreaks: remaining.length > 0 ? remaining : undefined,
      };
    }
    case 'WhileStatement': {
      const statement = node as ESTree.WhileStatement;
      const initialTestFlow = evaluateNodeFlow(statement.test, unhandled, context);
      if (context.throwTracking.active && initialTestFlow.threwUnhandled) {
        context.throwTracking.hit = true;
      }
      const afterTest = initialTestFlow.unhandled;
      const testHandled = expressionHandlesResponse(statement.test, context);
      const bodyResult = analyzeStatement(statement.body, afterTest, context);
      let reachesTest = false;
      let beforeTest = false;
      if (bodyResult.fallsThrough) {
        reachesTest = true;
        beforeTest = beforeTest || bodyResult.unhandled;
      }
      if (bodyResult.continueUnhandled !== undefined) {
        reachesTest = true;
        beforeTest = beforeTest || bodyResult.continueUnhandled;
      }
      let backExit = false;
      if (reachesTest && !testHandled) {
        const backTestFlow = evaluateNodeFlow(statement.test, beforeTest, context);
        if (context.throwTracking.active && backTestFlow.threwUnhandled) {
          context.throwTracking.hit = true;
        }
        backExit = backTestFlow.unhandled;
      }
      const after = afterTest || backExit || (bodyResult.breakUnhandled ?? false);
      return {
        unhandled: after,
        fallsThrough: true,
        breakUnhandled: null,
        labeledBreaks: bodyResult.labeledBreaks,
      };
    }
    case 'DoWhileStatement': {
      const statement = node as ESTree.DoWhileStatement;
      const bodyResult = analyzeStatement(statement.body, unhandled, context);
      let reachesTest = false;
      let beforeTest = false;
      if (bodyResult.fallsThrough) {
        reachesTest = true;
        beforeTest = beforeTest || bodyResult.unhandled;
      }
      if (bodyResult.continueUnhandled !== undefined) {
        reachesTest = true;
        beforeTest = beforeTest || bodyResult.continueUnhandled;
      }
      let conditionExit = false;
      if (reachesTest) {
        const testFlow = evaluateNodeFlow(statement.test, beforeTest, context);
        if (context.throwTracking.active && testFlow.threwUnhandled) {
          context.throwTracking.hit = true;
        }
        conditionExit = testFlow.unhandled;
      }
      const after = conditionExit || (bodyResult.breakUnhandled ?? false);
      return {
        unhandled: after,
        fallsThrough: reachesTest || bodyResult.breakUnhandled !== null,
        breakUnhandled: null,
        labeledBreaks: bodyResult.labeledBreaks,
      };
    }
    case 'ForStatement': {
      const statement = node as ESTree.ForStatement;
      let state = unhandled;
      if (statement.init !== null) {
        if (statement.init.type === 'VariableDeclaration') {
          const initResult = analyzeStatement(statement.init, state, context);
          state = initResult.unhandled;
        } else {
          const initFlow = evaluateNodeFlow(statement.init, state, context);
          if (context.throwTracking.active && initFlow.threwUnhandled) {
            context.throwTracking.hit = true;
          }
          state = initFlow.unhandled;
        }
      }
      let afterTest = state;
      let testHandled = false;
      if (statement.test !== null) {
        const testFlow = evaluateNodeFlow(statement.test, state, context);
        if (context.throwTracking.active && testFlow.threwUnhandled) {
          context.throwTracking.hit = true;
        }
        afterTest = testFlow.unhandled;
        testHandled = expressionHandlesResponse(statement.test, context);
      }
      const bodyResult = analyzeStatement(statement.body, afterTest, context);
      let reachesUpdate = false;
      let beforeUpdate = false;
      if (bodyResult.fallsThrough) {
        reachesUpdate = true;
        beforeUpdate = beforeUpdate || bodyResult.unhandled;
      }
      if (bodyResult.continueUnhandled !== undefined) {
        reachesUpdate = true;
        beforeUpdate = beforeUpdate || bodyResult.continueUnhandled;
      }
      let afterUpdate = beforeUpdate;
      if (reachesUpdate && statement.update !== null) {
        const updateFlow = evaluateNodeFlow(statement.update, beforeUpdate, context);
        if (context.throwTracking.active && updateFlow.threwUnhandled) {
          context.throwTracking.hit = true;
        }
        afterUpdate = updateFlow.unhandled;
      }
      let normalExit = false;
      if (statement.test !== null) {
        normalExit = afterTest || (reachesUpdate && !testHandled ? afterUpdate : false);
      }
      const after = normalExit || (bodyResult.breakUnhandled ?? false);
      return {
        unhandled: after,
        fallsThrough: statement.test !== null || bodyResult.breakUnhandled !== null,
        breakUnhandled: null,
        labeledBreaks: bodyResult.labeledBreaks,
      };
    }
    case 'ForInStatement':
    case 'ForOfStatement': {
      const statement = node as ESTree.ForInStatement | ESTree.ForOfStatement;
      const rightFlow = evaluateNodeFlow(statement.right, unhandled, context);
      if (context.throwTracking.active && rightFlow.threwUnhandled) {
        context.throwTracking.hit = true;
      }
      let state = rightFlow.unhandled;
      const isAsyncBodyIteration =
        node.type === 'ForOfStatement' &&
        (node as { await?: boolean }).await === true &&
        isResponseBodyMember(statement.right, context);
      if (isAsyncBodyIteration) state = false;
      const bodyResult = analyzeStatement(statement.body, state, context);
      const normalExit =
        state ||
        (bodyResult.fallsThrough ? bodyResult.unhandled : false) ||
        (bodyResult.continueUnhandled ?? false);
      const after = normalExit || (bodyResult.breakUnhandled ?? false);
      return {
        unhandled: after,
        fallsThrough: true,
        breakUnhandled: null,
        labeledBreaks: bodyResult.labeledBreaks,
      };
    }
    case 'SwitchStatement':
      return analyzeSwitchStatement(node as ESTree.SwitchStatement, unhandled, context);
    case 'BreakStatement': {
      const breakStatement = node as ESTree.BreakStatement;
      if (breakStatement.label !== null) {
        return {
          unhandled,
          fallsThrough: false,
          breakUnhandled: null,
          labeledBreaks: [{ label: breakStatement.label.name, unhandled }],
        };
      }
      return { unhandled, fallsThrough: false, breakUnhandled: unhandled };
    }
    case 'ContinueStatement':
      return {
        unhandled,
        fallsThrough: false,
        breakUnhandled: null,
        continueUnhandled: unhandled,
      };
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
