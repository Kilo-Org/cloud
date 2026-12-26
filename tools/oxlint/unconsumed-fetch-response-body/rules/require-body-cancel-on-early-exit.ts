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

type ReaderState = ReadonlySet<Variable>;

function mergeReaderStates(states: readonly ReaderState[]): ReaderState {
  const first = states[0];
  if (first === undefined) return new Set();
  if (states.length === 1) return first;
  const merged = new Set<Variable>();
  for (const variable of first) {
    if (states.every(state => state.has(variable))) merged.add(variable);
  }
  return merged;
}

type AnalysisContext = {
  readonly sourceCode: SourceCode;
  readonly variable: Variable;
  readonly name: string;
  readonly targetNode: ESTree.Node;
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

function isReaderReference(
  expression: ESTree.Expression,
  context: AnalysisContext,
  readers: ReaderState
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    const variable = resolveVariable(context.sourceCode, target as ESTree.IdentifierReference);
    return variable !== null && readers.has(variable);
  }
  return target.type === 'CallExpression' && isGetReaderCall(target, context);
}

function isReaderHandlingCall(
  call: ESTree.CallExpression,
  context: AnalysisContext,
  readers: ReaderState
): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return false;
  const method = memberPropertyName(callee);
  if (method === null || !READER_CONSUME_METHODS.has(method)) return false;
  return isReaderReference(callee.object as ESTree.Expression, context, readers);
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

function callDirectlyHandlesResponse(
  call: ESTree.CallExpression,
  context: AnalysisContext,
  readers: ReaderState
): boolean {
  return (
    isBodyCancelCall(call, context) ||
    isBodyConsumeCall(call, context) ||
    isBodyStreamConsumeCall(call, context) ||
    isReaderHandlingCall(call, context, readers)
  );
}

type ExpressionFlow = {
  readonly unhandled: boolean;
  readonly threwUnhandled: boolean;
  readonly readers: ReaderState;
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

function evaluateClassNodeFlow(
  node: ESTree.Node,
  unhandled: boolean,
  context: AnalysisContext,
  readers: ReaderState
): ExpressionFlow {
  let state = unhandled;
  let threw = false;
  let currentReaders = readers;
  const evaluateChild = (child: unknown) => {
    if (!isNode(child)) return;
    const flow = evaluateNodeFlow(child, state, context, currentReaders);
    threw = threw || flow.threwUnhandled;
    state = flow.unhandled;
    currentReaders = flow.readers;
  };
  const evaluateStaticBlock = (statements: readonly ESTree.Statement[]) => {
    const previousTracking = {
      active: context.throwTracking.active,
      hit: context.throwTracking.hit,
    };
    context.throwTracking.active = true;
    context.throwTracking.hit = false;
    let result: FlowResult = {
      unhandled: state,
      fallsThrough: false,
      breakUnhandled: null,
      readers: currentReaders,
    };
    try {
      result = analyzeBlock(statements, state, currentReaders, context);
    } finally {
      const localThrow = context.throwTracking.hit;
      context.throwTracking.active = previousTracking.active;
      context.throwTracking.hit = previousTracking.hit;
      threw = threw || localThrow;
    }
    if (!result.fallsThrough) {
      state = false;
      currentReaders = result.readers;
      return false;
    }
    state = result.unhandled;
    currentReaders = result.readers;
    return true;
  };
  const classRecord = node as unknown as {
    superClass?: unknown;
    decorators?: readonly unknown[];
    body?: { body?: readonly unknown[] };
  };
  evaluateChild(classRecord.superClass);
  for (const decorator of classRecord.decorators ?? []) {
    evaluateChild(decorator);
  }
  for (const element of classRecord.body?.body ?? []) {
    if (!isNode(element)) continue;
    const elementRecord = element as unknown as Record<string, unknown>;
    if (Array.isArray(elementRecord.decorators)) {
      for (const decorator of elementRecord.decorators) evaluateChild(decorator);
    }
    if (
      (element.type === 'MethodDefinition' || element.type === 'PropertyDefinition') &&
      elementRecord.computed === true
    ) {
      evaluateChild(elementRecord.key);
    }
    if (element.type === 'PropertyDefinition' && elementRecord.static === true) {
      evaluateChild(elementRecord.value);
    }
    if (element.type === 'StaticBlock' && Array.isArray(elementRecord.body)) {
      if (!evaluateStaticBlock(elementRecord.body as readonly ESTree.Statement[])) {
        return { unhandled: false, threwUnhandled: threw, readers: currentReaders };
      }
    }
  }
  return {
    unhandled: state,
    threwUnhandled: threw || (state && nodeMayThrow(node, context.sourceCode)),
    readers: currentReaders,
  };
}

/**
 * Evaluate an expression in JavaScript evaluation order, tracking whether the
 * response body is still unhandled on normal completion and whether evaluation
 * can throw while the body is unhandled.
 */
function evaluateNodeFlow(
  node: ESTree.Node,
  unhandled: boolean,
  context: AnalysisContext,
  readers: ReaderState
): ExpressionFlow {
  if (isFunctionNode(node)) {
    return { unhandled, threwUnhandled: false, readers };
  }
  if (isClassNode(node)) {
    return evaluateClassNodeFlow(node, unhandled, context, readers);
  }

  switch (node.type) {
    case 'ParenthesizedExpression':
    case 'ChainExpression':
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      return evaluateNodeFlow(
        (node as { expression: ESTree.Node }).expression,
        unhandled,
        context,
        readers
      );
    case 'Identifier':
    case 'Literal':
    case 'ThisExpression':
    case 'Super':
    case 'MetaProperty':
    case 'PrivateIdentifier':
    case 'TemplateElement':
    case 'EmptyStatement':
    case 'DebuggerStatement':
      return { unhandled, threwUnhandled: false, readers };
    case 'SequenceExpression': {
      const sequence = node as ESTree.SequenceExpression;
      let state = unhandled;
      let threw = false;
      let currentReaders = readers;
      for (const expression of sequence.expressions) {
        const flow = evaluateNodeFlow(expression, state, context, currentReaders);
        threw = threw || flow.threwUnhandled;
        state = flow.unhandled;
        currentReaders = flow.readers;
      }
      return { unhandled: state, threwUnhandled: threw, readers: currentReaders };
    }
    case 'ConditionalExpression': {
      const conditional = node as ESTree.ConditionalExpression;
      const testFlow = evaluateNodeFlow(conditional.test, unhandled, context, readers);
      const consequentFlow = evaluateNodeFlow(
        conditional.consequent,
        testFlow.unhandled,
        context,
        testFlow.readers
      );
      const alternateFlow = evaluateNodeFlow(
        conditional.alternate,
        testFlow.unhandled,
        context,
        testFlow.readers
      );
      return {
        unhandled: consequentFlow.unhandled || alternateFlow.unhandled,
        threwUnhandled:
          testFlow.threwUnhandled || consequentFlow.threwUnhandled || alternateFlow.threwUnhandled,
        readers: mergeReaderStates([consequentFlow.readers, alternateFlow.readers]),
      };
    }
    case 'LogicalExpression': {
      const logical = node as ESTree.LogicalExpression;
      const leftFlow = evaluateNodeFlow(logical.left, unhandled, context, readers);
      const skipUnhandled =
        logical.operator === '&&' && isResponseValue(logical.left, context)
          ? false
          : leftFlow.unhandled;
      const rightFlow = evaluateNodeFlow(
        logical.right,
        leftFlow.unhandled,
        context,
        leftFlow.readers
      );
      return {
        unhandled: skipUnhandled || rightFlow.unhandled,
        threwUnhandled: leftFlow.threwUnhandled || rightFlow.threwUnhandled,
        readers: mergeReaderStates([leftFlow.readers, rightFlow.readers]),
      };
    }
    case 'AssignmentExpression': {
      const assignment = node as ESTree.AssignmentExpression;
      const leftFlow = evaluateNodeFlow(assignment.left, unhandled, context, readers);
      const rightFlow = evaluateNodeFlow(
        assignment.right,
        leftFlow.unhandled,
        context,
        leftFlow.readers
      );
      const isLogical =
        assignment.operator === '&&=' ||
        assignment.operator === '||=' ||
        assignment.operator === '??=';
      const unhandledAfter = isLogical
        ? leftFlow.unhandled || rightFlow.unhandled
        : rightFlow.unhandled;
      let nextReaders = rightFlow.readers;
      const assignmentTarget = unwrapNode(assignment.left);
      if (assignmentTarget.type === 'Identifier') {
        const variable = resolveVariable(
          context.sourceCode,
          assignmentTarget as ESTree.IdentifierReference
        );
        if (variable !== null) {
          const updated = new Set(nextReaders);
          const right = unwrap(assignment.right);
          if (
            assignment.operator === '=' &&
            right.type === 'CallExpression' &&
            isGetReaderCall(right, context)
          ) {
            updated.add(variable);
          } else {
            updated.delete(variable);
          }
          nextReaders = updated;
        }
      }
      return {
        unhandled: node === context.targetNode ? true : unhandledAfter,
        threwUnhandled: leftFlow.threwUnhandled || rightFlow.threwUnhandled,
        readers: nextReaders,
      };
    }
    case 'AwaitExpression': {
      const argumentFlow = evaluateNodeFlow(
        (node as ESTree.AwaitExpression).argument,
        unhandled,
        context,
        readers
      );
      return {
        unhandled: argumentFlow.unhandled,
        threwUnhandled: argumentFlow.threwUnhandled || argumentFlow.unhandled,
        readers: argumentFlow.readers,
      };
    }
    case 'UnaryExpression':
      return evaluateNodeFlow(
        (node as ESTree.UnaryExpression).argument,
        unhandled,
        context,
        readers
      );
    case 'UpdateExpression':
      return evaluateNodeFlow(
        (node as ESTree.UpdateExpression).argument,
        unhandled,
        context,
        readers
      );
    case 'SpreadElement':
      return evaluateNodeFlow((node as ESTree.SpreadElement).argument, unhandled, context, readers);
    case 'YieldExpression': {
      const yieldExpression = node as ESTree.YieldExpression;
      if (yieldExpression.argument === null) {
        return { unhandled, threwUnhandled: false, readers };
      }
      return evaluateNodeFlow(yieldExpression.argument, unhandled, context, readers);
    }
    case 'AssignmentPattern': {
      const pattern = node as ESTree.AssignmentPattern;
      const leftFlow = evaluateNodeFlow(pattern.left, unhandled, context, readers);
      const rightFlow = evaluateNodeFlow(
        pattern.right,
        leftFlow.unhandled,
        context,
        leftFlow.readers
      );
      return {
        unhandled: leftFlow.unhandled || rightFlow.unhandled,
        threwUnhandled: leftFlow.threwUnhandled || rightFlow.threwUnhandled,
        readers: mergeReaderStates([leftFlow.readers, rightFlow.readers]),
      };
    }
    case 'Property': {
      const property = node as ESTree.Property;
      let state = unhandled;
      let threw = false;
      let currentReaders = readers;
      if (property.computed) {
        const keyFlow = evaluateNodeFlow(property.key, state, context, currentReaders);
        threw = threw || keyFlow.threwUnhandled;
        state = keyFlow.unhandled;
        currentReaders = keyFlow.readers;
      }
      const valueFlow = evaluateNodeFlow(property.value, state, context, currentReaders);
      return {
        unhandled: valueFlow.unhandled,
        threwUnhandled: threw || valueFlow.threwUnhandled,
        readers: valueFlow.readers,
      };
    }
    case 'BinaryExpression': {
      const binary = node as ESTree.BinaryExpression;
      const leftFlow = evaluateNodeFlow(binary.left, unhandled, context, readers);
      const rightFlow = evaluateNodeFlow(
        binary.right,
        leftFlow.unhandled,
        context,
        leftFlow.readers
      );
      return {
        unhandled: rightFlow.unhandled,
        threwUnhandled: leftFlow.threwUnhandled || rightFlow.threwUnhandled,
        readers: rightFlow.readers,
      };
    }
    case 'TemplateLiteral': {
      const template = node as ESTree.TemplateLiteral;
      let state = unhandled;
      let threw = false;
      let currentReaders = readers;
      for (const expression of template.expressions) {
        const flow = evaluateNodeFlow(expression, state, context, currentReaders);
        threw = threw || flow.threwUnhandled;
        state = flow.unhandled;
        currentReaders = flow.readers;
      }
      return { unhandled: state, threwUnhandled: threw, readers: currentReaders };
    }
    case 'TaggedTemplateExpression': {
      const tagged = node as ESTree.TaggedTemplateExpression;
      const tagFlow = evaluateNodeFlow(tagged.tag, unhandled, context, readers);
      const templateFlow = evaluateNodeFlow(
        tagged.quasi,
        tagFlow.unhandled,
        context,
        tagFlow.readers
      );
      return {
        unhandled: templateFlow.unhandled,
        threwUnhandled:
          tagFlow.threwUnhandled || templateFlow.threwUnhandled || templateFlow.unhandled,
        readers: templateFlow.readers,
      };
    }
    case 'ArrayExpression': {
      const array = node as ESTree.ArrayExpression;
      let state = unhandled;
      let threw = false;
      let currentReaders = readers;
      for (const element of array.elements) {
        if (element === null) continue;
        const flow = evaluateNodeFlow(element, state, context, currentReaders);
        threw = threw || flow.threwUnhandled;
        state = flow.unhandled;
        currentReaders = flow.readers;
      }
      return { unhandled: state, threwUnhandled: threw, readers: currentReaders };
    }
    case 'ObjectExpression': {
      const object = node as ESTree.ObjectExpression;
      let state = unhandled;
      let threw = false;
      let currentReaders = readers;
      for (const property of object.properties) {
        const flow = evaluateNodeFlow(property, state, context, currentReaders);
        threw = threw || flow.threwUnhandled;
        state = flow.unhandled;
        currentReaders = flow.readers;
      }
      return { unhandled: state, threwUnhandled: threw, readers: currentReaders };
    }
    case 'MemberExpression': {
      const member = node as ESTree.MemberExpression;
      const objectFlow = evaluateNodeFlow(member.object, unhandled, context, readers);
      const guardState: OptionalGuardState = isOptionalMember(member)
        ? isResponseValue(member.object as ESTree.Expression, context)
          ? 'safe'
          : 'unsafe'
        : 'none';
      let propertyFlow: ExpressionFlow = {
        unhandled: objectFlow.unhandled,
        threwUnhandled: false,
        readers: objectFlow.readers,
      };
      if (member.computed) {
        propertyFlow = evaluateNodeFlow(
          member.property,
          objectFlow.unhandled,
          context,
          objectFlow.readers
        );
      }
      const threwUnhandled = objectFlow.threwUnhandled || propertyFlow.threwUnhandled;
      if (guardState === 'none') {
        return {
          unhandled: propertyFlow.unhandled,
          threwUnhandled,
          readers: propertyFlow.readers,
        };
      }
      const skipUnhandled = guardState === 'safe' ? false : objectFlow.unhandled;
      return {
        unhandled: skipUnhandled || propertyFlow.unhandled,
        threwUnhandled,
        readers: propertyFlow.readers,
      };
    }
    case 'CallExpression': {
      const call = node as ESTree.CallExpression;
      const calleeFlow = evaluateNodeFlow(call.callee, unhandled, context, readers);
      let guardState = optionalGuardState(call.callee, context);
      if (isOptionalCall(call)) {
        const selfState: OptionalGuardState = isResponseValue(call.callee, context)
          ? 'safe'
          : 'unsafe';
        guardState = mergeOptionalGuardState(guardState, selfState);
      }
      let argsState = calleeFlow.unhandled;
      let argsThrew = false;
      let argsReaders = calleeFlow.readers;
      let argsPassedCovered = false;
      for (const argument of call.arguments) {
        const argumentFlow = evaluateNodeFlow(argument, argsState, context, argsReaders);
        argsThrew = argsThrew || argumentFlow.threwUnhandled;
        if (argumentFlow.unhandled && argumentPassesResponse(argument, context)) {
          argsPassedCovered = true;
        }
        argsState = argumentFlow.unhandled;
        argsReaders = argumentFlow.readers;
      }
      const directHandled = callDirectlyHandlesResponse(call, context, calleeFlow.readers);
      const handledBeforeArgs = directHandled && calleeFlow.unhandled;
      const handles = handledBeforeArgs || argsPassedCovered;
      const continueUnhandled = argsState && !handles;
      const threwUnhandled = calleeFlow.threwUnhandled || argsThrew || (!handles && argsState);
      if (guardState === 'none') {
        return { unhandled: continueUnhandled, threwUnhandled, readers: argsReaders };
      }
      const skipUnhandled = guardState === 'safe' ? false : calleeFlow.unhandled;
      return {
        unhandled: skipUnhandled || continueUnhandled,
        threwUnhandled,
        readers: argsReaders,
      };
    }
    case 'NewExpression': {
      const newExpression = node as ESTree.NewExpression;
      const calleeFlow = evaluateNodeFlow(newExpression.callee, unhandled, context, readers);
      let state = calleeFlow.unhandled;
      let threw = calleeFlow.threwUnhandled;
      let currentReaders = calleeFlow.readers;
      for (const argument of newExpression.arguments) {
        const flow = evaluateNodeFlow(argument, state, context, currentReaders);
        threw = threw || flow.threwUnhandled;
        state = flow.unhandled;
        currentReaders = flow.readers;
      }
      return {
        unhandled: state,
        threwUnhandled: threw || state,
        readers: currentReaders,
      };
    }
    case 'ImportExpression': {
      const importExpression = node as unknown as { source: ESTree.Node };
      const sourceFlow = evaluateNodeFlow(importExpression.source, unhandled, context, readers);
      return {
        unhandled: sourceFlow.unhandled,
        threwUnhandled: sourceFlow.threwUnhandled || sourceFlow.unhandled,
        readers: sourceFlow.readers,
      };
    }
    default: {
      const keys = context.sourceCode.visitorKeys[node.type] ?? [];
      const record = node as unknown as Record<string, unknown>;
      let state = unhandled;
      let threw = false;
      let currentReaders = readers;
      for (const key of keys) {
        const child = record[key];
        const items = Array.isArray(child) ? child : [child];
        for (const item of items) {
          if (!isNode(item)) continue;
          const flow = evaluateNodeFlow(item, state, context, currentReaders);
          threw = threw || flow.threwUnhandled;
          state = flow.unhandled;
          currentReaders = flow.readers;
        }
      }
      return { unhandled: state, threwUnhandled: threw, readers: currentReaders };
    }
  }
}

function withoutReporting<T>(context: AnalysisContext, run: () => T): T {
  context.suppression.depth++;
  try {
    return run();
  } finally {
    context.suppression.depth--;
  }
}

function expressionHandlesResponse(
  expression: ESTree.Expression,
  context: AnalysisContext,
  readers: ReaderState
): boolean {
  const target = unwrap(expression);
  if (target.type === 'FunctionExpression' || target.type === 'ArrowFunctionExpression') {
    return false;
  }
  return withoutReporting(context, () => {
    const flow = evaluateNodeFlow(target, true, context, readers);
    return !flow.unhandled && !flow.threwUnhandled;
  });
}

function expressionAlwaysHandlesWithoutThrow(
  expression: ESTree.Expression,
  context: AnalysisContext,
  readers: ReaderState
): boolean {
  return withoutReporting(context, () => {
    const flow = evaluateNodeFlow(unwrap(expression), true, context, readers);
    return !flow.unhandled && !flow.threwUnhandled;
  });
}

function expressionMayThrowWhileUnhandled(
  expression: ESTree.Expression,
  context: AnalysisContext,
  readers: ReaderState
): boolean {
  return withoutReporting(
    context,
    () => evaluateNodeFlow(unwrap(expression), true, context, readers).threwUnhandled
  );
}

function readersAfterDeclaration(
  declarator: ESTree.VariableDeclarator,
  context: AnalysisContext,
  readers: ReaderState
): ReaderState {
  if (declarator.init === null || declarator.id.type !== 'Identifier') return readers;
  const init = unwrap(declarator.init);
  if (init.type !== 'CallExpression' || !isGetReaderCall(init, context)) return readers;
  const identifier = declarator.id as ESTree.IdentifierReference;
  const variable =
    resolveDeclaredVariable(context.sourceCode, identifier, declarator, declarator.id.name) ??
    resolveVariable(context.sourceCode, identifier);
  if (variable === null || readers.has(variable)) return readers;
  const updated = new Set(readers);
  updated.add(variable);
  return updated;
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
  context: AnalysisContext,
  readers: ReaderState
): boolean {
  if (argument === null) return false;
  if (expressionHandlesResponse(argument, context, readers)) return true;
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
  readonly readers: ReaderState;
};

type FlowResult = {
  readonly unhandled: boolean;
  readonly fallsThrough: boolean;
  readonly breakUnhandled: boolean | null;
  readonly breakReaders?: ReaderState | null;
  readonly continueUnhandled?: boolean;
  readonly continueReaders?: ReaderState;
  readonly labeledBreaks?: readonly LabeledBreak[];
  readonly labeledContinues?: readonly LabeledBreak[];
  readonly readers: ReaderState;
};

function mergeBreak(first: boolean | null, second: boolean | null): boolean | null {
  if (first === null) return second;
  if (second === null) return first;
  return first || second;
}

function mergeBreakReaders(
  first: ReaderState | null | undefined,
  second: ReaderState | null | undefined
): ReaderState | null {
  if (first === null || first === undefined) return second ?? null;
  if (second === null || second === undefined) return first;
  return mergeReaderStates([first, second]);
}

function mergeContinue(
  first: boolean | undefined,
  second: boolean | undefined
): boolean | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return first || second;
}

function mergeContinueReaders(
  first: ReaderState | undefined,
  second: ReaderState | undefined
): ReaderState | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return mergeReaderStates([first, second]);
}

function mergeLabeledBreaks(
  first: readonly LabeledBreak[] | undefined,
  second: readonly LabeledBreak[] | undefined
): readonly LabeledBreak[] | undefined {
  if (first === undefined || first.length === 0) return second;
  if (second === undefined || second.length === 0) return first;
  const merged = new Map<string, { unhandled: boolean; readers: ReaderState }>();
  for (const entry of [...first, ...second]) {
    const existing = merged.get(entry.label);
    if (existing === undefined) {
      merged.set(entry.label, { unhandled: entry.unhandled, readers: entry.readers });
    } else {
      merged.set(entry.label, {
        unhandled: existing.unhandled || entry.unhandled,
        readers: mergeReaderStates([existing.readers, entry.readers]),
      });
    }
  }
  return [...merged.entries()].map(([label, value]) => ({
    label,
    unhandled: value.unhandled,
    readers: value.readers,
  }));
}

function mergeBranches(first: FlowResult, second: FlowResult): FlowResult {
  const readerStates: ReaderState[] = [];
  const unhandledReaderStates: ReaderState[] = [];
  if (first.fallsThrough) {
    readerStates.push(first.readers);
    if (first.unhandled) unhandledReaderStates.push(first.readers);
  }
  if (second.fallsThrough) {
    readerStates.push(second.readers);
    if (second.unhandled) unhandledReaderStates.push(second.readers);
  }
  return {
    unhandled:
      (first.fallsThrough ? first.unhandled : false) ||
      (second.fallsThrough ? second.unhandled : false),
    fallsThrough: first.fallsThrough || second.fallsThrough,
    breakUnhandled: mergeBreak(first.breakUnhandled, second.breakUnhandled),
    breakReaders: mergeBreakReaders(first.breakReaders, second.breakReaders),
    continueUnhandled: mergeContinue(first.continueUnhandled, second.continueUnhandled),
    continueReaders: mergeContinueReaders(first.continueReaders, second.continueReaders),
    labeledBreaks: mergeLabeledBreaks(first.labeledBreaks, second.labeledBreaks),
    labeledContinues: mergeLabeledBreaks(first.labeledContinues, second.labeledContinues),
    readers: mergeReaderStates(
      unhandledReaderStates.length > 0 ? unhandledReaderStates : readerStates
    ),
  };
}

function consumeLabeledContinues(
  entries: readonly LabeledBreak[] | undefined,
  labels: readonly string[]
): {
  matching: boolean | undefined;
  matchingReaders: ReaderState | undefined;
  remaining: readonly LabeledBreak[] | undefined;
} {
  if (entries === undefined || entries.length === 0) {
    return { matching: undefined, matchingReaders: undefined, remaining: undefined };
  }
  let matching: boolean | undefined;
  let matchingReaders: ReaderState | undefined;
  const remaining: LabeledBreak[] = [];
  for (const entry of entries) {
    if (labels.includes(entry.label)) {
      matching = mergeContinue(matching, entry.unhandled);
      matchingReaders = mergeContinueReaders(matchingReaders, entry.readers);
    } else {
      remaining.push(entry);
    }
  }
  return {
    matching,
    matchingReaders,
    remaining: remaining.length > 0 ? remaining : undefined,
  };
}

function analyzeBlock(
  statements: readonly ESTree.Statement[],
  unhandled: boolean,
  readers: ReaderState,
  context: AnalysisContext
): FlowResult {
  let currentUnhandled = unhandled;
  let currentReaders = readers;
  let fallsThrough = true;
  let breakUnhandled: boolean | null = null;
  let breakReaders: ReaderState | null = null;
  let continueUnhandled: boolean | undefined;
  let continueReaders: ReaderState | undefined;
  let labeledBreaks: readonly LabeledBreak[] | undefined;
  let labeledContinues: readonly LabeledBreak[] | undefined;
  for (const statement of statements) {
    if (!fallsThrough) break;
    const result = analyzeStatement(statement, currentUnhandled, currentReaders, context);
    currentUnhandled = result.unhandled;
    currentReaders = result.readers;
    fallsThrough = result.fallsThrough;
    breakUnhandled = mergeBreak(breakUnhandled, result.breakUnhandled);
    breakReaders = mergeBreakReaders(breakReaders, result.breakReaders);
    continueUnhandled = mergeContinue(continueUnhandled, result.continueUnhandled);
    continueReaders = mergeContinueReaders(continueReaders, result.continueReaders);
    labeledBreaks = mergeLabeledBreaks(labeledBreaks, result.labeledBreaks);
    labeledContinues = mergeLabeledBreaks(labeledContinues, result.labeledContinues);
  }
  return {
    unhandled: currentUnhandled,
    fallsThrough,
    breakUnhandled,
    breakReaders,
    continueUnhandled,
    continueReaders,
    labeledBreaks,
    labeledContinues,
    readers: currentReaders,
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
  if (isFunctionNode(node)) return false;
  if (isClassNode(node)) {
    const classNode = node as unknown as {
      superClass?: ESTree.Node | null;
      body: { body: readonly ESTree.Node[] };
      decorators?: readonly ESTree.Node[];
    };
    if (classNode.superClass != null && nodeMayThrow(classNode.superClass, sourceCode)) return true;
    for (const decorator of classNode.decorators ?? []) {
      if (nodeMayThrow(decorator, sourceCode)) return true;
    }
    for (const element of classNode.body.body) {
      const record = element as unknown as Record<string, unknown>;
      for (const decorator of Array.isArray(record.decorators) ? record.decorators : []) {
        if (isNode(decorator) && nodeMayThrow(decorator, sourceCode)) return true;
      }
      if (
        (element.type === 'MethodDefinition' || element.type === 'PropertyDefinition') &&
        record.computed === true &&
        isNode(record.key) &&
        nodeMayThrow(record.key, sourceCode)
      ) {
        return true;
      }
      if (
        element.type === 'PropertyDefinition' &&
        record.static === true &&
        isNode(record.value) &&
        nodeMayThrow(record.value, sourceCode)
      ) {
        return true;
      }
      if (element.type === 'StaticBlock') {
        const body = record.body;
        if (Array.isArray(body)) {
          for (const statement of body) {
            if (isNode(statement) && nodeMayThrow(statement, sourceCode)) return true;
          }
        }
      }
    }
    return false;
  }
  switch (node.type) {
    case 'CallExpression':
    case 'NewExpression':
    case 'AwaitExpression':
    case 'ImportExpression':
    case 'ThrowStatement':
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
  readers: ReaderState,
  context: AnalysisContext
): boolean {
  if (isNarrowBestEffortTry(statements, context)) return false;
  let state = unhandled;
  let currentReaders = readers;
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
      const result = analyzeStatement(statement, state, currentReaders, context);
      if (!result.fallsThrough) return context.throwTracking.hit;
      state = result.unhandled;
      currentReaders = result.readers;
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
        declarator =>
          (declarator.init !== null && nodeMayThrow(declarator.init, context.sourceCode)) ||
          nodeMayThrow(declarator.id, context.sourceCode)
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
        nodeMayThrow(statement.left, context.sourceCode) ||
        statementMayThrow(statement.body, context)
      );
    }
    case 'FunctionDeclaration':
      return false;
    case 'ClassDeclaration':
      return nodeMayThrow(node, context.sourceCode);
    default:
      return nodeMayThrow(node, context.sourceCode);
  }
}

function branchContinuesOrExitsSafely(
  branch: ESTree.Statement,
  bodyAbsentOnPath: boolean,
  context: AnalysisContext,
  readers: ReaderState
): boolean {
  if (statementAlwaysFallsThrough(branch, context)) return true;
  if (bodyAbsentOnPath) return true;
  return statementAlwaysHandles(branch, context, readers);
}

function statementContinuesAcross(
  node: ESTree.Node,
  context: AnalysisContext,
  readers: ReaderState
): boolean {
  if (statementAlwaysFallsThrough(node, context)) return true;
  if (node.type === 'LabeledStatement') {
    return statementContinuesAcross((node as ESTree.LabeledStatement).body, context, readers);
  }
  if (node.type !== 'IfStatement') return false;
  const statement = node as ESTree.IfStatement;
  if (expressionMayThrowWhileUnhandled(statement.test, context, readers)) return false;
  const presence = conditionBodyPresence(statement.test, context);
  const consequentOk = branchContinuesOrExitsSafely(
    statement.consequent,
    presence === 'absent',
    context,
    readers
  );
  const alternateOk =
    statement.alternate === null ||
    branchContinuesOrExitsSafely(statement.alternate, presence === 'present', context, readers);
  return consequentOk && alternateOk;
}

function blockAlwaysHandles(
  statements: readonly ESTree.Statement[],
  context: AnalysisContext,
  readers: ReaderState
): boolean {
  for (const statement of statements) {
    if (statementAlwaysHandles(statement, context, readers)) return true;
    if (!statementContinuesAcross(statement, context, readers)) return false;
    if (statementMayThrow(statement, context)) return false;
  }
  return false;
}

function statementAlwaysHandles(
  node: ESTree.Node,
  context: AnalysisContext,
  readers: ReaderState
): boolean {
  switch (node.type) {
    case 'BlockStatement':
      return blockAlwaysHandles((node as ESTree.BlockStatement).body, context, readers);
    case 'ExpressionStatement':
      return expressionAlwaysHandlesWithoutThrow(
        (node as ESTree.ExpressionStatement).expression,
        context,
        readers
      );
    case 'VariableDeclaration': {
      const declaration = node as ESTree.VariableDeclaration;
      for (const declarator of declaration.declarations) {
        if (
          declarator.init !== null &&
          expressionAlwaysHandlesWithoutThrow(declarator.init, context, readers)
        ) {
          return true;
        }
        if (
          (declarator.init !== null && nodeMayThrow(declarator.init, context.sourceCode)) ||
          nodeMayThrow(declarator.id, context.sourceCode)
        ) {
          return false;
        }
      }
      return false;
    }
    case 'IfStatement': {
      const statement = node as ESTree.IfStatement;
      if (expressionAlwaysHandlesWithoutThrow(statement.test, context, readers)) return true;
      if (expressionMayThrowWhileUnhandled(statement.test, context, readers)) return false;
      const presence = conditionBodyPresence(statement.test, context);
      const consequentOk =
        presence === 'absent' || statementAlwaysHandles(statement.consequent, context, readers);
      const alternateOk =
        presence === 'present' ||
        (statement.alternate !== null &&
          statementAlwaysHandles(statement.alternate, context, readers));
      return consequentOk && alternateOk;
    }
    case 'TryStatement': {
      const statement = node as ESTree.TryStatement;
      if (
        statement.finalizer !== null &&
        statementAlwaysHandles(statement.finalizer, context, readers)
      ) {
        return true;
      }
      if (statement.handler === null) {
        return statementAlwaysHandles(statement.block, context, readers);
      }
      if (isNarrowBestEffortTry(statement.block.body, context)) return true;
      return (
        statementAlwaysHandles(statement.block, context, readers) &&
        statementAlwaysHandles(statement.handler.body, context, readers)
      );
    }
    case 'ReturnStatement':
    case 'ThrowStatement': {
      const statement = node as ESTree.ReturnStatement | ESTree.ThrowStatement;
      if (
        statement.argument === null ||
        !exitHandlesResponse(statement.argument, context, readers)
      ) {
        return false;
      }
      const argumentFlow = withoutReporting(context, () =>
        evaluateNodeFlow(statement.argument as ESTree.Expression, true, context, readers)
      );
      return !argumentFlow.threwUnhandled;
    }
    case 'LabeledStatement':
      return statementAlwaysHandles((node as ESTree.LabeledStatement).body, context, readers);
    default:
      return false;
  }
}

function analyzeBlockWithoutThrowTracking(
  statements: readonly ESTree.Statement[],
  unhandled: boolean,
  readers: ReaderState,
  context: AnalysisContext
): FlowResult {
  if (!context.throwTracking.active) return analyzeBlock(statements, unhandled, readers, context);
  const previous = {
    active: context.throwTracking.active,
    hit: context.throwTracking.hit,
  };
  context.throwTracking.active = false;
  try {
    return analyzeBlock(statements, unhandled, readers, context);
  } finally {
    context.throwTracking.active = previous.active;
    context.throwTracking.hit = previous.hit;
  }
}

function applyFinalizerToInheritedExit(
  finalizerBody: readonly ESTree.Statement[],
  entry: { readonly unhandled: boolean; readonly readers: ReaderState },
  context: AnalysisContext
): { unhandled: boolean; readers: ReaderState } {
  const previousTracking = {
    active: context.throwTracking.active,
    hit: context.throwTracking.hit,
  };
  context.throwTracking.active = false;
  try {
    const result = analyzeBlock(finalizerBody, entry.unhandled, entry.readers, context);
    return { unhandled: result.unhandled, readers: result.readers };
  } finally {
    context.throwTracking.active = previousTracking.active;
    context.throwTracking.hit = previousTracking.hit;
  }
}

function applyFinalizerToLabeledExits(
  finalizerBody: readonly ESTree.Statement[],
  entries: readonly LabeledBreak[] | undefined,
  context: AnalysisContext
): readonly LabeledBreak[] | undefined {
  if (entries === undefined || entries.length === 0) return undefined;
  return entries.map(entry => {
    const applied = applyFinalizerToInheritedExit(finalizerBody, entry, context);
    return { label: entry.label, unhandled: applied.unhandled, readers: applied.readers };
  });
}

function analyzeTryStatement(
  node: ESTree.TryStatement,
  unhandled: boolean,
  readers: ReaderState,
  context: AnalysisContext
): FlowResult {
  const finalizerHandles =
    node.finalizer !== null && blockAlwaysHandles(node.finalizer.body, context, readers);
  if (finalizerHandles && node.finalizer !== null) {
    context.suppression.depth++;
    try {
      analyzeBlockWithoutThrowTracking(node.block.body, unhandled, readers, context);
      if (node.handler !== null) {
        analyzeBlockWithoutThrowTracking(node.handler.body.body, false, readers, context);
      }
      const finalizerResult = analyzeBlockWithoutThrowTracking(
        node.finalizer.body,
        false,
        readers,
        context
      );
      return {
        unhandled: false,
        fallsThrough: finalizerResult.fallsThrough,
        breakUnhandled: finalizerResult.breakUnhandled,
        breakReaders: finalizerResult.breakReaders,
        continueUnhandled: finalizerResult.continueUnhandled,
        continueReaders: finalizerResult.continueReaders,
        labeledBreaks: finalizerResult.labeledBreaks,
        labeledContinues: finalizerResult.labeledContinues,
        readers: finalizerResult.readers,
      };
    } finally {
      context.suppression.depth--;
    }
  }

  let tryResult: FlowResult;
  if (node.handler === null) {
    tryResult = analyzeBlock(node.block.body, unhandled, readers, context);
  } else {
    context.caughtThrows.depth++;
    try {
      tryResult = analyzeBlockWithoutThrowTracking(node.block.body, unhandled, readers, context);
    } finally {
      context.caughtThrows.depth--;
    }
  }
  let merged = tryResult;
  if (node.handler !== null) {
    const catchStart = computeCatchStart(node.block.body, unhandled, readers, context);
    const catchResult = analyzeBlock(node.handler.body.body, catchStart, readers, context);
    merged = mergeBranches(tryResult, catchResult);
  }
  if (node.finalizer === null) return merged;

  const finalizerResult = analyzeBlock(
    node.finalizer.body,
    merged.unhandled,
    merged.readers,
    context
  );
  const finalizerFallsThrough = merged.fallsThrough && finalizerResult.fallsThrough;
  const finalizerContinues = finalizerResult.fallsThrough;

  let breakUnhandled = finalizerResult.breakUnhandled;
  let breakReaders = finalizerResult.breakReaders ?? null;
  if (finalizerContinues && merged.breakUnhandled !== null) {
    const inherited = applyFinalizerToInheritedExit(
      node.finalizer.body,
      { unhandled: merged.breakUnhandled, readers: merged.breakReaders ?? new Set<Variable>() },
      context
    );
    breakUnhandled = mergeBreak(breakUnhandled, inherited.unhandled);
    breakReaders = mergeBreakReaders(breakReaders, inherited.readers);
  }
  let continueUnhandled = finalizerResult.continueUnhandled;
  let continueReaders = finalizerResult.continueReaders;
  if (finalizerContinues && merged.continueUnhandled !== undefined) {
    const inherited = applyFinalizerToInheritedExit(
      node.finalizer.body,
      {
        unhandled: merged.continueUnhandled,
        readers: merged.continueReaders ?? new Set<Variable>(),
      },
      context
    );
    continueUnhandled = mergeContinue(continueUnhandled, inherited.unhandled);
    continueReaders = mergeContinueReaders(continueReaders, inherited.readers);
  }
  return {
    unhandled: finalizerResult.unhandled,
    fallsThrough: finalizerFallsThrough,
    breakUnhandled,
    breakReaders,
    continueUnhandled,
    continueReaders,
    labeledBreaks: mergeLabeledBreaks(
      finalizerResult.labeledBreaks,
      finalizerContinues
        ? applyFinalizerToLabeledExits(node.finalizer.body, merged.labeledBreaks, context)
        : undefined
    ),
    labeledContinues: mergeLabeledBreaks(
      finalizerResult.labeledContinues,
      finalizerContinues
        ? applyFinalizerToLabeledExits(node.finalizer.body, merged.labeledContinues, context)
        : undefined
    ),
    readers: finalizerResult.readers,
  };
}

function isIterationStatementChain(node: ESTree.Node): boolean {
  let current = node;
  while (current.type === 'LabeledStatement') {
    current = (current as ESTree.LabeledStatement).body;
  }
  return (
    current.type === 'WhileStatement' ||
    current.type === 'DoWhileStatement' ||
    current.type === 'ForStatement' ||
    current.type === 'ForInStatement' ||
    current.type === 'ForOfStatement'
  );
}

function loopContinuation(
  result: FlowResult,
  matchingLabeledContinue: boolean | undefined,
  matchingLabeledContinueReaders: ReaderState | undefined
): { reaches: boolean; before: boolean; readers: ReaderState } {
  let reaches = false;
  let before = false;
  const readerStates: ReaderState[] = [];
  if (result.fallsThrough) {
    reaches = true;
    before = before || result.unhandled;
    readerStates.push(result.readers);
  }
  if (result.continueUnhandled !== undefined) {
    reaches = true;
    before = before || result.continueUnhandled;
    if (result.continueReaders !== undefined) readerStates.push(result.continueReaders);
  }
  if (matchingLabeledContinue !== undefined) {
    reaches = true;
    before = before || matchingLabeledContinue;
    if (matchingLabeledContinueReaders !== undefined) {
      readerStates.push(matchingLabeledContinueReaders);
    }
  }
  return {
    reaches,
    before,
    readers: readerStates.length > 0 ? mergeReaderStates(readerStates) : result.readers,
  };
}

function analyzeSwitchStatement(
  node: ESTree.SwitchStatement,
  unhandled: boolean,
  readers: ReaderState,
  context: AnalysisContext
): FlowResult {
  const discriminantFlow = evaluateNodeFlow(node.discriminant, unhandled, context, readers);
  if (context.throwTracking.active && discriminantFlow.threwUnhandled) {
    context.throwTracking.hit = true;
  }
  let state = discriminantFlow.unhandled;
  let testReaders = discriminantFlow.readers;
  const exitReaderStates: ReaderState[] = [];

  const hasDefault = node.cases.some(switchCase => switchCase.test === null);
  let fallthrough: boolean | null = null;
  let fallthroughReaders: ReaderState | null = null;
  let afterReachable = false;
  let afterUnhandled = false;
  let continueUnhandled: boolean | undefined;
  let continueReaders: ReaderState | undefined;
  let labeledBreaks: readonly LabeledBreak[] | undefined;
  let labeledContinues: readonly LabeledBreak[] | undefined;
  for (const switchCase of node.cases) {
    if (switchCase.test !== null) {
      const testFlow = evaluateNodeFlow(switchCase.test, state, context, testReaders);
      if (context.throwTracking.active && testFlow.threwUnhandled) {
        context.throwTracking.hit = true;
      }
      state = testFlow.unhandled;
      testReaders = testFlow.readers;
    }
    const entry = state || (fallthrough ?? false);
    const entryReaders =
      fallthroughReaders === null
        ? testReaders
        : mergeReaderStates([testReaders, fallthroughReaders]);
    const result = analyzeBlock(switchCase.consequent, entry, entryReaders, context);
    if (result.breakUnhandled !== null) {
      afterReachable = true;
      afterUnhandled = afterUnhandled || result.breakUnhandled;
      exitReaderStates.push(result.breakReaders ?? result.readers);
    }
    continueUnhandled = mergeContinue(continueUnhandled, result.continueUnhandled);
    continueReaders = mergeContinueReaders(continueReaders, result.continueReaders);
    labeledBreaks = mergeLabeledBreaks(labeledBreaks, result.labeledBreaks);
    labeledContinues = mergeLabeledBreaks(labeledContinues, result.labeledContinues);
    fallthrough = result.fallsThrough ? result.unhandled : null;
    fallthroughReaders = result.fallsThrough ? result.readers : null;
  }
  if (fallthrough !== null) {
    afterReachable = true;
    afterUnhandled = afterUnhandled || fallthrough;
    if (fallthroughReaders !== null) exitReaderStates.push(fallthroughReaders);
  }
  if (!hasDefault) {
    afterReachable = true;
    afterUnhandled = afterUnhandled || state;
    exitReaderStates.push(testReaders);
  }
  return {
    unhandled: afterUnhandled,
    fallsThrough: afterReachable,
    breakUnhandled: null,
    continueUnhandled,
    continueReaders,
    labeledBreaks,
    labeledContinues,
    readers: exitReaderStates.length > 0 ? mergeReaderStates(exitReaderStates) : testReaders,
  };
}

function analyzeStatement(
  node: ESTree.Node,
  unhandled: boolean,
  readers: ReaderState,
  context: AnalysisContext,
  loopLabels: readonly string[] = []
): FlowResult {
  switch (node.type) {
    case 'BlockStatement':
      return analyzeBlock((node as ESTree.BlockStatement).body, unhandled, readers, context);
    case 'ExpressionStatement': {
      const expression = (node as ESTree.ExpressionStatement).expression;
      const flow = evaluateNodeFlow(expression, unhandled, context, readers);
      if (context.throwTracking.active && flow.threwUnhandled) {
        context.throwTracking.hit = true;
      }
      return {
        unhandled: flow.unhandled,
        fallsThrough: true,
        breakUnhandled: null,
        readers: flow.readers,
      };
    }
    case 'VariableDeclaration': {
      const declaration = node as ESTree.VariableDeclaration;
      let current = unhandled;
      let currentReaders = readers;
      for (const declarator of declaration.declarations) {
        if (declarator.init !== null) {
          const flow = evaluateNodeFlow(declarator.init, current, context, currentReaders);
          if (context.throwTracking.active && flow.threwUnhandled) {
            context.throwTracking.hit = true;
          }
          current = declarator === context.targetNode ? true : flow.unhandled;
          currentReaders = readersAfterDeclaration(declarator, context, flow.readers);
        }
        if (declarator.id.type !== 'Identifier') {
          const idFlow = evaluateNodeFlow(declarator.id, current, context, currentReaders);
          if (context.throwTracking.active && idFlow.threwUnhandled) {
            context.throwTracking.hit = true;
          }
          current = idFlow.unhandled;
          currentReaders = idFlow.readers;
        }
      }
      return {
        unhandled: current,
        fallsThrough: true,
        breakUnhandled: null,
        readers: currentReaders,
      };
    }
    case 'ReturnStatement':
    case 'ThrowStatement': {
      const statement = node as ESTree.ReturnStatement | ESTree.ThrowStatement;
      const argument = statement.argument;
      const argumentHandlesResponse = exitHandlesResponse(argument, context, readers);
      const argumentFlow =
        argument !== null
          ? evaluateNodeFlow(argument, unhandled, context, readers)
          : { unhandled, threwUnhandled: false, readers };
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
      return {
        unhandled,
        fallsThrough: false,
        breakUnhandled: null,
        readers: argumentFlow.readers,
      };
    }
    case 'IfStatement': {
      const statement = node as ESTree.IfStatement;
      const testFlow = evaluateNodeFlow(statement.test, unhandled, context, readers);
      if (context.throwTracking.active && testFlow.threwUnhandled) {
        context.throwTracking.hit = true;
      }
      const base = testFlow.unhandled;
      const baseReaders = testFlow.readers;
      const presence = conditionBodyPresence(statement.test, context);
      const consequent = analyzeStatement(
        statement.consequent,
        presence === 'absent' ? false : base,
        baseReaders,
        context
      );
      const alternate =
        statement.alternate !== null
          ? analyzeStatement(
              statement.alternate,
              presence === 'present' ? false : base,
              baseReaders,
              context
            )
          : {
              unhandled: presence === 'present' ? false : base,
              fallsThrough: true,
              breakUnhandled: null,
              readers: baseReaders,
            };
      return mergeBranches(consequent, alternate);
    }
    case 'TryStatement':
      return analyzeTryStatement(node as ESTree.TryStatement, unhandled, readers, context);
    case 'LabeledStatement': {
      const labeled = node as ESTree.LabeledStatement;
      const bodyLabels = isIterationStatementChain(labeled.body)
        ? [...loopLabels, labeled.label.name]
        : loopLabels;
      const result = analyzeStatement(labeled.body, unhandled, readers, context, bodyLabels);
      let breakUnhandled: boolean | null = null;
      let breakReaders: ReaderState | null = null;
      let hasBreak = false;
      const remaining: LabeledBreak[] = [];
      for (const entry of result.labeledBreaks ?? []) {
        if (entry.label === labeled.label.name) {
          hasBreak = true;
          breakUnhandled = mergeBreak(breakUnhandled, entry.unhandled);
          breakReaders = mergeBreakReaders(breakReaders, entry.readers);
        } else {
          remaining.push(entry);
        }
      }
      const bodyFallsThrough = result.fallsThrough;
      const exitReaderStates: ReaderState[] = [];
      const unhandledExitReaderStates: ReaderState[] = [];
      if (bodyFallsThrough) {
        exitReaderStates.push(result.readers);
        if (result.unhandled) unhandledExitReaderStates.push(result.readers);
      }
      if (breakReaders !== null) {
        exitReaderStates.push(breakReaders);
        if (breakUnhandled === true) unhandledExitReaderStates.push(breakReaders);
      }
      const readerStates =
        unhandledExitReaderStates.length > 0 ? unhandledExitReaderStates : exitReaderStates;
      return {
        unhandled: (bodyFallsThrough ? result.unhandled : false) || breakUnhandled === true,
        fallsThrough: bodyFallsThrough || hasBreak,
        breakUnhandled: result.breakUnhandled,
        breakReaders: result.breakReaders,
        continueUnhandled: result.continueUnhandled,
        continueReaders: result.continueReaders,
        labeledBreaks: remaining.length > 0 ? remaining : undefined,
        labeledContinues: result.labeledContinues,
        readers: readerStates.length > 0 ? mergeReaderStates(readerStates) : result.readers,
      };
    }
    case 'WhileStatement': {
      const statement = node as ESTree.WhileStatement;
      const initialTestFlow = evaluateNodeFlow(statement.test, unhandled, context, readers);
      if (context.throwTracking.active && initialTestFlow.threwUnhandled) {
        context.throwTracking.hit = true;
      }
      const afterTest = initialTestFlow.unhandled;
      const testReaders = initialTestFlow.readers;
      const testHandled = expressionHandlesResponse(statement.test, context, readers);
      const bodyResult = analyzeStatement(statement.body, afterTest, testReaders, context);
      const match = consumeLabeledContinues(bodyResult.labeledContinues, loopLabels);
      const continuation = loopContinuation(bodyResult, match.matching, match.matchingReaders);
      const exitReaderStates: ReaderState[] = [testReaders];
      if (bodyResult.breakReaders != null) exitReaderStates.push(bodyResult.breakReaders);
      let backExit = false;
      let nextEntry = false;
      let nextReaders = continuation.reaches ? continuation.readers : testReaders;
      if (continuation.reaches && !testHandled) {
        const backTestFlow = evaluateNodeFlow(
          statement.test,
          continuation.before,
          context,
          continuation.readers
        );
        if (context.throwTracking.active && backTestFlow.threwUnhandled) {
          context.throwTracking.hit = true;
        }
        backExit = backTestFlow.unhandled;
        nextEntry = backTestFlow.unhandled;
        nextReaders = backTestFlow.readers;
        exitReaderStates.push(backTestFlow.readers);
      } else if (continuation.reaches) {
        exitReaderStates.push(continuation.readers);
      }
      let after = afterTest || backExit || (bodyResult.breakUnhandled ?? false);
      let labeledBreaks = bodyResult.labeledBreaks;
      let labeledContinues = match.remaining;
      if (continuation.reaches && nextEntry && !afterTest) {
        const secondBody = analyzeStatement(statement.body, true, nextReaders, context);
        const secondMatch = consumeLabeledContinues(secondBody.labeledContinues, loopLabels);
        const secondContinuation = loopContinuation(
          secondBody,
          secondMatch.matching,
          secondMatch.matchingReaders
        );
        if (secondBody.breakReaders != null) exitReaderStates.push(secondBody.breakReaders);
        if (secondContinuation.reaches && !testHandled) {
          const secondBackTestFlow = evaluateNodeFlow(
            statement.test,
            secondContinuation.before,
            context,
            secondContinuation.readers
          );
          if (context.throwTracking.active && secondBackTestFlow.threwUnhandled) {
            context.throwTracking.hit = true;
          }
          after = after || secondBackTestFlow.unhandled;
          exitReaderStates.push(secondBackTestFlow.readers);
        } else if (secondContinuation.reaches) {
          exitReaderStates.push(secondContinuation.readers);
        }
        after = after || (secondBody.breakUnhandled ?? false);
        labeledBreaks = mergeLabeledBreaks(labeledBreaks, secondBody.labeledBreaks);
        labeledContinues = mergeLabeledBreaks(labeledContinues, secondMatch.remaining);
      }
      return {
        unhandled: after,
        fallsThrough: true,
        breakUnhandled: null,
        labeledBreaks,
        labeledContinues,
        readers: mergeReaderStates(exitReaderStates),
      };
    }
    case 'DoWhileStatement': {
      const statement = node as ESTree.DoWhileStatement;
      const bodyResult = analyzeStatement(statement.body, unhandled, readers, context);
      const match = consumeLabeledContinues(bodyResult.labeledContinues, loopLabels);
      const continuation = loopContinuation(bodyResult, match.matching, match.matchingReaders);
      const exitReaderStates: ReaderState[] = [];
      if (bodyResult.breakReaders != null) exitReaderStates.push(bodyResult.breakReaders);
      let conditionExit = false;
      let nextEntry = false;
      let nextReaders = continuation.reaches ? continuation.readers : bodyResult.readers;
      if (continuation.reaches) {
        const testFlow = evaluateNodeFlow(
          statement.test,
          continuation.before,
          context,
          continuation.readers
        );
        if (context.throwTracking.active && testFlow.threwUnhandled) {
          context.throwTracking.hit = true;
        }
        conditionExit = testFlow.unhandled;
        nextEntry = testFlow.unhandled;
        nextReaders = testFlow.readers;
        exitReaderStates.push(testFlow.readers);
      }
      let after = conditionExit || (bodyResult.breakUnhandled ?? false);
      let labeledBreaks = bodyResult.labeledBreaks;
      let labeledContinues = match.remaining;
      let reachesTest = continuation.reaches;
      if (continuation.reaches && nextEntry && !unhandled) {
        const secondBody = analyzeStatement(statement.body, true, nextReaders, context);
        const secondMatch = consumeLabeledContinues(secondBody.labeledContinues, loopLabels);
        const secondContinuation = loopContinuation(
          secondBody,
          secondMatch.matching,
          secondMatch.matchingReaders
        );
        reachesTest = reachesTest || secondContinuation.reaches;
        if (secondBody.breakReaders != null) exitReaderStates.push(secondBody.breakReaders);
        if (secondContinuation.reaches) {
          const secondTestFlow = evaluateNodeFlow(
            statement.test,
            secondContinuation.before,
            context,
            secondContinuation.readers
          );
          if (context.throwTracking.active && secondTestFlow.threwUnhandled) {
            context.throwTracking.hit = true;
          }
          after = after || secondTestFlow.unhandled;
          exitReaderStates.push(secondTestFlow.readers);
        }
        after = after || (secondBody.breakUnhandled ?? false);
        labeledBreaks = mergeLabeledBreaks(labeledBreaks, secondBody.labeledBreaks);
        labeledContinues = mergeLabeledBreaks(labeledContinues, secondMatch.remaining);
      }
      return {
        unhandled: after,
        fallsThrough: reachesTest || bodyResult.breakUnhandled !== null,
        breakUnhandled: null,
        labeledBreaks,
        labeledContinues,
        readers:
          exitReaderStates.length > 0 ? mergeReaderStates(exitReaderStates) : bodyResult.readers,
      };
    }
    case 'ForStatement': {
      const statement = node as ESTree.ForStatement;
      let state = unhandled;
      let stateReaders = readers;
      if (statement.init !== null) {
        if (statement.init.type === 'VariableDeclaration') {
          const initResult = analyzeStatement(statement.init, state, stateReaders, context);
          state = initResult.unhandled;
          stateReaders = initResult.readers;
        } else {
          const initFlow = evaluateNodeFlow(statement.init, state, context, stateReaders);
          if (context.throwTracking.active && initFlow.threwUnhandled) {
            context.throwTracking.hit = true;
          }
          state = initFlow.unhandled;
          stateReaders = initFlow.readers;
        }
      }
      let afterTest = state;
      let testReaders = stateReaders;
      let testHandled = false;
      if (statement.test !== null) {
        const testFlow = evaluateNodeFlow(statement.test, state, context, stateReaders);
        if (context.throwTracking.active && testFlow.threwUnhandled) {
          context.throwTracking.hit = true;
        }
        afterTest = testFlow.unhandled;
        testReaders = testFlow.readers;
        testHandled = expressionHandlesResponse(statement.test, context, stateReaders);
      }
      const bodyResult = analyzeStatement(statement.body, afterTest, testReaders, context);
      const match = consumeLabeledContinues(bodyResult.labeledContinues, loopLabels);
      const continuation = loopContinuation(bodyResult, match.matching, match.matchingReaders);
      const exitReaderStates: ReaderState[] = [];
      if (statement.test !== null) exitReaderStates.push(testReaders);
      if (bodyResult.breakReaders != null) exitReaderStates.push(bodyResult.breakReaders);
      let afterUpdate = continuation.before;
      let afterUpdateReaders = continuation.readers;
      if (continuation.reaches && statement.update !== null) {
        const updateFlow = evaluateNodeFlow(
          statement.update,
          continuation.before,
          context,
          afterUpdateReaders
        );
        if (context.throwTracking.active && updateFlow.threwUnhandled) {
          context.throwTracking.hit = true;
        }
        afterUpdate = updateFlow.unhandled;
        afterUpdateReaders = updateFlow.readers;
      }
      let backTestExit = false;
      let nextEntry = false;
      let nextEntryReaders = afterUpdateReaders;
      if (statement.test !== null) {
        if (continuation.reaches && !testHandled) {
          const backTestFlow = evaluateNodeFlow(
            statement.test,
            afterUpdate,
            context,
            afterUpdateReaders
          );
          if (context.throwTracking.active && backTestFlow.threwUnhandled) {
            context.throwTracking.hit = true;
          }
          backTestExit = backTestFlow.unhandled;
          nextEntry = backTestFlow.unhandled;
          nextEntryReaders = backTestFlow.readers;
          exitReaderStates.push(backTestFlow.readers);
        } else if (continuation.reaches) {
          exitReaderStates.push(afterUpdateReaders);
        }
      } else if (continuation.reaches) {
        nextEntry = afterUpdate;
        nextEntryReaders = afterUpdateReaders;
      }
      let after = afterTest || backTestExit || (bodyResult.breakUnhandled ?? false);
      let labeledBreaks = bodyResult.labeledBreaks;
      let labeledContinues = match.remaining;
      if (continuation.reaches && nextEntry && !afterTest) {
        const secondBody = analyzeStatement(statement.body, nextEntry, nextEntryReaders, context);
        const secondMatch = consumeLabeledContinues(secondBody.labeledContinues, loopLabels);
        const secondContinuation = loopContinuation(
          secondBody,
          secondMatch.matching,
          secondMatch.matchingReaders
        );
        if (secondBody.breakReaders != null) exitReaderStates.push(secondBody.breakReaders);
        let secondAfterUpdate = secondContinuation.before;
        let secondReaders = secondContinuation.readers;
        if (secondContinuation.reaches && statement.update !== null) {
          const secondUpdateFlow = evaluateNodeFlow(
            statement.update,
            secondContinuation.before,
            context,
            secondReaders
          );
          if (context.throwTracking.active && secondUpdateFlow.threwUnhandled) {
            context.throwTracking.hit = true;
          }
          secondAfterUpdate = secondUpdateFlow.unhandled;
          secondReaders = secondUpdateFlow.readers;
        }
        if (statement.test !== null) {
          if (secondContinuation.reaches && !testHandled) {
            const secondBackTestFlow = evaluateNodeFlow(
              statement.test,
              secondAfterUpdate,
              context,
              secondReaders
            );
            if (context.throwTracking.active && secondBackTestFlow.threwUnhandled) {
              context.throwTracking.hit = true;
            }
            after = after || secondBackTestFlow.unhandled;
            exitReaderStates.push(secondBackTestFlow.readers);
          } else if (secondContinuation.reaches) {
            exitReaderStates.push(secondReaders);
          }
        } else if (secondContinuation.reaches) {
          after = after || secondAfterUpdate;
        }
        after = after || (secondBody.breakUnhandled ?? false);
        labeledBreaks = mergeLabeledBreaks(labeledBreaks, secondBody.labeledBreaks);
        labeledContinues = mergeLabeledBreaks(labeledContinues, secondMatch.remaining);
      }
      return {
        unhandled: after,
        fallsThrough: statement.test !== null || bodyResult.breakUnhandled !== null,
        breakUnhandled: null,
        labeledBreaks,
        labeledContinues,
        readers:
          exitReaderStates.length > 0 ? mergeReaderStates(exitReaderStates) : nextEntryReaders,
      };
    }
    case 'ForInStatement':
    case 'ForOfStatement': {
      const statement = node as ESTree.ForInStatement | ESTree.ForOfStatement;
      const rightFlow = evaluateNodeFlow(statement.right, unhandled, context, readers);
      if (context.throwTracking.active && rightFlow.threwUnhandled) {
        context.throwTracking.hit = true;
      }
      const isAsyncBodyIteration =
        node.type === 'ForOfStatement' &&
        (node as { await?: boolean }).await === true &&
        isResponseBodyMember(statement.right, context);
      const zeroIterationUnhandled = isAsyncBodyIteration ? false : rightFlow.unhandled;
      const leftFlow = evaluateNodeFlow(
        statement.left,
        zeroIterationUnhandled,
        context,
        rightFlow.readers
      );
      if (context.throwTracking.active && leftFlow.threwUnhandled) {
        context.throwTracking.hit = true;
      }
      const bodyResult = analyzeStatement(
        statement.body,
        leftFlow.unhandled,
        leftFlow.readers,
        context
      );
      const match = consumeLabeledContinues(bodyResult.labeledContinues, loopLabels);
      const continuation = loopContinuation(bodyResult, match.matching, match.matchingReaders);
      const exitReaderStates: ReaderState[] = [rightFlow.readers];
      if (bodyResult.fallsThrough) exitReaderStates.push(bodyResult.readers);
      if (continuation.reaches) exitReaderStates.push(continuation.readers);
      if (bodyResult.breakReaders != null) exitReaderStates.push(bodyResult.breakReaders);
      let after =
        zeroIterationUnhandled ||
        (continuation.reaches ? continuation.before : false) ||
        (bodyResult.breakUnhandled ?? false);
      let labeledBreaks = bodyResult.labeledBreaks;
      let labeledContinues = match.remaining;
      if (continuation.reaches && continuation.before && !leftFlow.unhandled) {
        const secondLeftFlow = evaluateNodeFlow(
          statement.left,
          true,
          context,
          continuation.readers
        );
        if (context.throwTracking.active && secondLeftFlow.threwUnhandled) {
          context.throwTracking.hit = true;
        }
        const secondBody = analyzeStatement(
          statement.body,
          secondLeftFlow.unhandled,
          secondLeftFlow.readers,
          context
        );
        const secondMatch = consumeLabeledContinues(secondBody.labeledContinues, loopLabels);
        const secondContinuation = loopContinuation(
          secondBody,
          secondMatch.matching,
          secondMatch.matchingReaders
        );
        if (secondBody.fallsThrough) exitReaderStates.push(secondBody.readers);
        if (secondContinuation.reaches) exitReaderStates.push(secondContinuation.readers);
        if (secondBody.breakReaders != null) exitReaderStates.push(secondBody.breakReaders);
        after =
          after ||
          (secondContinuation.reaches ? secondContinuation.before : false) ||
          (secondBody.breakUnhandled ?? false);
        labeledBreaks = mergeLabeledBreaks(labeledBreaks, secondBody.labeledBreaks);
        labeledContinues = mergeLabeledBreaks(labeledContinues, secondMatch.remaining);
      }
      return {
        unhandled: after,
        fallsThrough: true,
        breakUnhandled: null,
        labeledBreaks,
        labeledContinues,
        readers: mergeReaderStates(exitReaderStates),
      };
    }
    case 'SwitchStatement':
      return analyzeSwitchStatement(node as ESTree.SwitchStatement, unhandled, readers, context);
    case 'BreakStatement': {
      const breakStatement = node as ESTree.BreakStatement;
      if (breakStatement.label !== null) {
        return {
          unhandled,
          fallsThrough: false,
          breakUnhandled: null,
          labeledBreaks: [{ label: breakStatement.label.name, unhandled, readers }],
          readers,
        };
      }
      return {
        unhandled,
        fallsThrough: false,
        breakUnhandled: unhandled,
        breakReaders: readers,
        readers,
      };
    }
    case 'ContinueStatement': {
      const continueStatement = node as ESTree.ContinueStatement;
      if (continueStatement.label !== null) {
        return {
          unhandled,
          fallsThrough: false,
          breakUnhandled: null,
          labeledContinues: [{ label: continueStatement.label.name, unhandled, readers }],
          readers,
        };
      }
      return {
        unhandled,
        fallsThrough: false,
        breakUnhandled: null,
        continueUnhandled: unhandled,
        continueReaders: readers,
        readers,
      };
    }
    case 'FunctionDeclaration':
      return { unhandled, fallsThrough: true, breakUnhandled: null, readers };
    case 'ClassDeclaration': {
      const flow = evaluateNodeFlow(node, unhandled, context, readers);
      if (context.throwTracking.active && flow.threwUnhandled) {
        context.throwTracking.hit = true;
      }
      return {
        unhandled: flow.unhandled,
        fallsThrough: true,
        breakUnhandled: null,
        readers: flow.readers,
      };
    }
    default:
      return { unhandled, fallsThrough: true, breakUnhandled: null, readers };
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
    suppression,
    caughtThrows: { depth: 0 },
    throwTracking: { active: false, hit: false },
    report: node => {
      if (suppression.depth === 0) report(node);
    },
  };

  analyzeBlock(statements, false, new Set(), context);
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
