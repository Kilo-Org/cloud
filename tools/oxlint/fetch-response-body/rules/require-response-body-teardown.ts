import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const WORKER_UTILS_SOURCE = '@kilocode/worker-utils';

const CONSUME_METHODS = new Set([
  'arrayBuffer',
  'blob',
  'bytes',
  'formData',
  'json',
  'text',
  'getReader',
]);

const OWNING_HELPER_NAME =
  /read|consume|drain|parse|forward|transfer|release|dispose|discard|cancel|close|teardown|cleanup|hand|own|take|accept|serve|send|pipe|use|tee/i;

const BODYLESS_STATUSES = new Set([101, 204, 205, 304]);

type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

type FlowState = { assigned: boolean; handled: boolean };

type TrackedAssignment =
  | { readonly kind: 'declarator'; readonly node: ESTree.VariableDeclarator }
  | { readonly kind: 'assignment'; readonly node: ESTree.AssignmentExpression };

type AnalysisEnvironment = {
  readonly sourceCode: SourceCode;
  readonly responseName: string;
  readonly responseVariable: Variable | null;
  readonly statusAliases: ReadonlySet<string>;
  readonly bodyAliases: ReadonlySet<string>;
  readonly assignment: TrackedAssignment;
  readonly report: (node: ESTree.Node) => void;
};

type BranchSafety = { readonly whenTrue: boolean; readonly whenFalse: boolean };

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

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    if (member.property.type === 'Identifier') return member.property.name;
    const property = member.property as unknown as { name?: unknown };
    return typeof property.name === 'string' ? property.name : null;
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

function resolveVariable(sourceCode: SourceCode, identifier: ESTree.Identifier): Variable | null {
  let scope: Scope | null = sourceCode.getScope(
    identifier as unknown as ESTree.IdentifierReference
  );
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function declaredVariable(sourceCode: SourceCode, identifier: ESTree.Identifier): Variable | null {
  for (const scope of sourceCode.scopeManager.scopes) {
    const variable = scope.set.get(identifier.name);
    if (
      variable !== undefined &&
      variable.identifiers.some(
        candidate => candidate.start === identifier.start && candidate.end === identifier.end
      )
    ) {
      return variable;
    }
  }
  return null;
}

function importKind(variable: Variable | null): 'direct' | 'namespace' | null {
  if (variable === null) return null;
  for (const definition of variable.defs) {
    if (definition.type !== 'ImportBinding' || definition.parent?.type !== 'ImportDeclaration') {
      continue;
    }
    if (definition.parent.source.value !== WORKER_UTILS_SOURCE) continue;
    const node = definition.node;
    if (node.type === 'ImportNamespaceSpecifier') return 'namespace';
    if (node.type !== 'ImportSpecifier') continue;
    const imported = node.imported;
    const name = imported.type === 'Identifier' ? imported.name : imported.value;
    if (name === 'fetchWithTimeout') return 'direct';
  }
  return null;
}

function isTrackedFetchCall(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee as ESTree.Expression);
  if (callee.type === 'Identifier') {
    return importKind(resolveVariable(sourceCode, callee)) === 'direct';
  }
  if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'fetchWithTimeout') {
    return false;
  }
  const object = unwrap(callee.object as ESTree.Expression);
  if (object.type !== 'Identifier') return false;
  return importKind(resolveVariable(sourceCode, object)) === 'namespace';
}

function isAwaitedTrackedFetchCall(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  let target = unwrap(expression);
  if (target.type === 'AwaitExpression') {
    target = unwrap(target.argument);
  }
  return isTrackedFetchCall(sourceCode, target);
}

function isResponseIdentifier(environment: AnalysisEnvironment, node: ESTree.Node): boolean {
  if (node.type !== 'Identifier') return false;
  if (environment.responseVariable !== null) {
    const variable = resolveVariable(environment.sourceCode, node);
    if (variable !== null) return variable === environment.responseVariable;
  }
  return node.name === environment.responseName;
}

function isStatusExpression(
  environment: AnalysisEnvironment,
  expression: ESTree.Expression
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return environment.statusAliases.has(target.name);
  }
  if (target.type !== 'MemberExpression' || memberPropertyName(target) !== 'status') return false;
  return isResponseIdentifier(environment, target.object as ESTree.Node);
}

function isBodyExpression(
  environment: AnalysisEnvironment,
  expression: ESTree.Expression
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return environment.bodyAliases.has(target.name);
  }
  if (target.type !== 'MemberExpression' || memberPropertyName(target) !== 'body') return false;
  return isResponseIdentifier(environment, target.object as ESTree.Node);
}

function isNullishLiteral(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Literal') return target.value === null || target.value === undefined;
  return target.type === 'Identifier' && target.name === 'undefined';
}

function isBodylessStatusLiteral(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  return (
    target.type === 'Literal' &&
    typeof target.value === 'number' &&
    BODYLESS_STATUSES.has(target.value)
  );
}

function calleeName(callee: ESTree.Expression): string | null {
  const target = unwrap(callee);
  if (target.type === 'Identifier') return target.name;
  if (target.type === 'MemberExpression') return memberPropertyName(target);
  return null;
}

function callArguments(call: ESTree.CallExpression | ESTree.NewExpression): ESTree.Expression[] {
  const args: ESTree.Expression[] = [];
  for (const argument of call.arguments) {
    if (argument !== null && argument.type !== 'SpreadElement') args.push(argument);
  }
  return args;
}

function isHandlingCall(environment: AnalysisEnvironment, call: ESTree.CallExpression): boolean {
  const callee = unwrap(call.callee as ESTree.Expression);
  if (callee.type === 'MemberExpression') {
    const property = memberPropertyName(callee);
    const object = callee.object as ESTree.Expression;
    if (property === 'cancel' && isBodyExpression(environment, object)) return true;
    if (
      property !== null &&
      CONSUME_METHODS.has(property) &&
      (isResponseIdentifier(environment, unwrap(object)) ||
        (property === 'getReader' && isBodyExpression(environment, object)))
    ) {
      return true;
    }
  }
  const name = calleeName(callee);
  if (name === null || !OWNING_HELPER_NAME.test(name)) return false;
  return callArguments(call).some(
    argument =>
      isResponseIdentifier(environment, unwrap(argument)) || isBodyExpression(environment, argument)
  );
}

function isHandlingNewExpression(
  environment: AnalysisEnvironment,
  node: ESTree.NewExpression
): boolean {
  if (calleeName(node.callee) !== 'Response') return false;
  return callArguments(node).some(argument => isBodyExpression(environment, argument));
}

function inspectExpression(
  environment: AnalysisEnvironment,
  node: ESTree.Node | null | undefined,
  state: FlowState
): void {
  if (node === null || node === undefined) return;
  if (environment.assignment.kind === 'assignment' && node === environment.assignment.node) {
    const assignmentNode = node as ESTree.AssignmentExpression;
    state.assigned = true;
    state.handled = false;
    inspectExpression(environment, assignmentNode.right, state);
    return;
  }
  if (isFunctionNode(node) || node.type === 'ClassExpression') return;
  if (node.type === 'CallExpression') {
    if (state.assigned && isHandlingCall(environment, node)) state.handled = true;
  } else if (node.type === 'NewExpression') {
    if (state.assigned && isHandlingNewExpression(environment, node)) state.handled = true;
  }
  const keys = environment.sourceCode.visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item)) inspectExpression(environment, item, state);
      }
    } else if (isNode(child)) {
      inspectExpression(environment, child, state);
    }
  }
}

function expressionTransfersResponse(
  environment: AnalysisEnvironment,
  expression: ESTree.Expression
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier':
      return isResponseIdentifier(environment, target);
    case 'MemberExpression':
      return isBodyExpression(environment, target);
    case 'AwaitExpression':
      return expressionTransfersResponse(environment, target.argument);
    case 'ConditionalExpression':
      return (
        expressionTransfersResponse(environment, target.consequent) &&
        expressionTransfersResponse(environment, target.alternate)
      );
    case 'LogicalExpression':
      return (
        expressionTransfersResponse(environment, target.left) &&
        expressionTransfersResponse(environment, target.right)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && expressionTransfersResponse(environment, last);
    }
    case 'ArrayExpression':
      return target.elements.some(
        element =>
          element !== null &&
          element.type !== 'SpreadElement' &&
          expressionTransfersResponse(environment, element)
      );
    case 'ObjectExpression':
      return target.properties.some(property => {
        if (property.type === 'SpreadElement') {
          return expressionTransfersResponse(environment, property.argument);
        }
        if (property.type !== 'Property') return false;
        if (property.kind === 'get' || property.kind === 'set') return false;
        const value = property.value as ESTree.Expression | ESTree.AssignmentPattern;
        return (
          value.type !== 'AssignmentPattern' && expressionTransfersResponse(environment, value)
        );
      });
    default:
      return false;
  }
}

function conditionSafety(
  environment: AnalysisEnvironment,
  expression: ESTree.Expression
): BranchSafety {
  const target = unwrap(expression);
  if (target.type === 'UnaryExpression' && target.operator === '!') {
    const inner = conditionSafety(environment, target.argument);
    return { whenTrue: inner.whenFalse, whenFalse: inner.whenTrue };
  }
  if (target.type === 'LogicalExpression') {
    const left = conditionSafety(environment, target.left);
    const right = conditionSafety(environment, target.right);
    if (target.operator === '&&') {
      return {
        whenTrue: left.whenTrue || right.whenTrue,
        whenFalse: left.whenFalse && right.whenFalse,
      };
    }
    if (target.operator === '||') {
      return {
        whenTrue: left.whenTrue && right.whenTrue,
        whenFalse: left.whenFalse || right.whenFalse,
      };
    }
    return { whenTrue: false, whenFalse: false };
  }
  if (target.type === 'BinaryExpression') {
    const operator = target.operator;
    const isEquality = operator === '===' || operator === '==';
    const isInequality = operator === '!==' || operator === '!=';
    if (!isEquality && !isInequality) return { whenTrue: false, whenFalse: false };
    let bodylessEquality = false;
    if (isStatusExpression(environment, target.left) && isBodylessStatusLiteral(target.right)) {
      bodylessEquality = true;
    } else if (
      isStatusExpression(environment, target.right) &&
      isBodylessStatusLiteral(target.left)
    ) {
      bodylessEquality = true;
    } else if (isBodyExpression(environment, target.left) && isNullishLiteral(target.right)) {
      bodylessEquality = true;
    } else if (isBodyExpression(environment, target.right) && isNullishLiteral(target.left)) {
      bodylessEquality = true;
    }
    if (!bodylessEquality) return { whenTrue: false, whenFalse: false };
    return isEquality ? { whenTrue: true, whenFalse: false } : { whenTrue: false, whenFalse: true };
  }
  if (isBodyExpression(environment, target)) {
    return { whenTrue: false, whenFalse: true };
  }
  return { whenTrue: false, whenFalse: false };
}

function isBodylessSwitchTest(
  environment: AnalysisEnvironment,
  expression: ESTree.Expression
): boolean {
  const target = unwrap(expression);
  if (isBodylessStatusLiteral(target)) return true;
  if (target.type === 'LogicalExpression' && target.operator === '||') {
    return (
      isBodylessSwitchTest(environment, target.left) ||
      isBodylessSwitchTest(environment, target.right)
    );
  }
  return false;
}

function mergeStates(left: FlowState | null, right: FlowState | null): FlowState | null {
  if (left === null) return right;
  if (right === null) return left;
  return {
    assigned: left.assigned || right.assigned,
    handled: (left.assigned ? left.handled : true) && (right.assigned ? right.handled : true),
  };
}

function cloneState(state: FlowState): FlowState {
  return { assigned: state.assigned, handled: state.handled };
}

function reportExitIfUnhandled(
  environment: AnalysisEnvironment,
  node: ESTree.ReturnStatement | ESTree.ThrowStatement,
  state: FlowState,
  exempt: boolean
): void {
  if (!state.assigned || state.handled || exempt) return;
  if (node.type === 'ReturnStatement' && node.argument !== null) {
    if (expressionTransfersResponse(environment, node.argument)) return;
  }
  environment.report(node);
}

function walkStatements(
  environment: AnalysisEnvironment,
  statements: readonly ESTree.Node[],
  state: FlowState,
  exempt: boolean
): FlowState | null {
  let current: FlowState | null = state;
  for (const statement of statements) {
    if (current === null) return null;
    current = walkStatement(environment, statement, current, exempt);
  }
  return current;
}

function walkVariableDeclaration(
  environment: AnalysisEnvironment,
  declaration: ESTree.VariableDeclaration,
  state: FlowState
): FlowState {
  for (const declarator of declaration.declarations) {
    if (
      environment.assignment.kind === 'declarator' &&
      declarator === environment.assignment.node
    ) {
      state.assigned = true;
      state.handled = false;
    }
    if (declarator.init !== null) {
      inspectExpression(environment, declarator.init, state);
    }
  }
  return state;
}

function containsPotentialThrow(environment: AnalysisEnvironment, node: ESTree.Node): boolean {
  if (isFunctionNode(node) || node.type === 'ClassExpression') return false;
  if (
    node.type === 'CallExpression' ||
    node.type === 'NewExpression' ||
    node.type === 'AwaitExpression' ||
    node.type === 'YieldExpression' ||
    node.type === 'ThrowStatement' ||
    node.type === 'AssignmentExpression' ||
    node.type === 'UpdateExpression'
  ) {
    return true;
  }
  const keys = environment.sourceCode.visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item) && containsPotentialThrow(environment, item)) return true;
      }
    } else if (isNode(child) && containsPotentialThrow(environment, child)) {
      return true;
    }
  }
  return false;
}

function expressionHandlesImmediately(
  environment: AnalysisEnvironment,
  expression: ESTree.Expression
): boolean {
  let target: ESTree.Node = unwrap(expression);
  for (;;) {
    if (target.type === 'AwaitExpression') {
      target = unwrap(target.argument);
      continue;
    }
    if (target.type === 'AssignmentExpression') {
      target = unwrap(target.right);
      continue;
    }
    if (target.type === 'UnaryExpression' && target.operator === 'void') {
      target = unwrap(target.argument);
      continue;
    }
    break;
  }
  if (target.type !== 'CallExpression' || !isHandlingCall(environment, target)) return false;
  return callArguments(target).every(argument => !containsPotentialThrow(environment, argument));
}

function statementHandlesImmediately(
  environment: AnalysisEnvironment,
  statement: ESTree.Node
): boolean {
  if (statement.type === 'ExpressionStatement') {
    return expressionHandlesImmediately(environment, statement.expression);
  }
  if (statement.type !== 'VariableDeclaration') return false;
  for (const declarator of statement.declarations) {
    if (declarator.init === null) continue;
    if (expressionHandlesImmediately(environment, declarator.init)) return true;
    if (containsPotentialThrow(environment, declarator.init)) return false;
  }
  return false;
}

function statementIsPure(environment: AnalysisEnvironment, statement: ESTree.Node): boolean {
  if (statement.type === 'ExpressionStatement') {
    return !containsPotentialThrow(environment, statement.expression);
  }
  if (statement.type === 'VariableDeclaration') {
    return statement.declarations.every(
      declarator =>
        declarator.init === null || !containsPotentialThrow(environment, declarator.init)
    );
  }
  return false;
}

function handlerEntryState(
  environment: AnalysisEnvironment,
  block: ESTree.BlockStatement,
  before: FlowState
): FlowState {
  const state = cloneState(before);
  if (state.handled) return state;
  for (const statement of block.body) {
    if (statementHandlesImmediately(environment, statement)) {
      state.handled = true;
      return state;
    }
    if (!statementIsPure(environment, statement)) return state;
  }
  return state;
}

function finallyUnconditionallyHandles(
  environment: AnalysisEnvironment,
  block: ESTree.BlockStatement
): boolean {
  for (const statement of block.body) {
    if (statement.type === 'ExpressionStatement') {
      const state: FlowState = { assigned: true, handled: false };
      inspectExpression(environment, statement.expression, state);
      if (state.handled) return true;
    } else if (statement.type === 'VariableDeclaration') {
      for (const declarator of statement.declarations) {
        if (declarator.init === null) continue;
        const state: FlowState = { assigned: true, handled: false };
        inspectExpression(environment, declarator.init, state);
        if (state.handled) return true;
      }
    } else if (statement.type === 'BlockStatement') {
      if (finallyUnconditionallyHandles(environment, statement)) return true;
    }
  }
  return false;
}

function walkIfStatement(
  environment: AnalysisEnvironment,
  statement: ESTree.IfStatement,
  state: FlowState,
  exempt: boolean
): FlowState | null {
  inspectExpression(environment, statement.test, state);
  const safety = conditionSafety(environment, statement.test);
  const base = cloneState(state);
  const consequent = walkStatement(
    environment,
    statement.consequent,
    cloneState(base),
    exempt || safety.whenTrue
  );
  const alternate =
    statement.alternate === null
      ? cloneState(base)
      : walkStatement(
          environment,
          statement.alternate,
          cloneState(base),
          exempt || safety.whenFalse
        );
  return mergeStates(consequent, alternate);
}

function walkTryStatement(
  environment: AnalysisEnvironment,
  statement: ESTree.TryStatement,
  state: FlowState,
  exempt: boolean
): FlowState | null {
  const before = cloneState(state);
  const finallyHandles =
    statement.finalizer !== null && finallyUnconditionallyHandles(environment, statement.finalizer);
  const blockResult = walkStatements(
    environment,
    statement.block.body,
    cloneState(before),
    exempt || finallyHandles
  );
  const handlerState = handlerEntryState(environment, statement.block, before);
  const handlerResult =
    statement.handler === null
      ? null
      : walkStatement(environment, statement.handler.body, handlerState, exempt || finallyHandles);
  let merged: FlowState | null =
    statement.handler === null ? blockResult : mergeStates(blockResult, handlerResult);
  if (statement.finalizer !== null) {
    const finalizerResult = walkStatements(
      environment,
      statement.finalizer.body,
      merged ?? cloneState(before),
      exempt || finallyHandles
    );
    if (merged !== null) merged = finalizerResult;
    if (finallyHandles && merged !== null) merged.handled = true;
  }
  return merged;
}

function walkSwitchStatement(
  environment: AnalysisEnvironment,
  statement: ESTree.SwitchStatement,
  state: FlowState,
  exempt: boolean
): FlowState | null {
  inspectExpression(environment, statement.discriminant, state);
  const statusDiscriminant = isStatusExpression(environment, statement.discriminant);
  const base = cloneState(state);
  let merged: FlowState | null = cloneState(base);
  for (const switchCase of statement.cases) {
    const caseBodyless =
      statusDiscriminant &&
      switchCase.test !== null &&
      isBodylessSwitchTest(environment, switchCase.test);
    const caseResult = walkStatements(
      environment,
      switchCase.consequent,
      cloneState(base),
      exempt || caseBodyless
    );
    merged = mergeStates(merged, caseResult);
  }
  return merged;
}

function walkLoop(
  environment: AnalysisEnvironment,
  statement:
    | ESTree.ForStatement
    | ESTree.ForInStatement
    | ESTree.ForOfStatement
    | ESTree.WhileStatement
    | ESTree.DoWhileStatement,
  state: FlowState,
  exempt: boolean
): FlowState | null {
  if (statement.type === 'ForStatement') {
    if (statement.init !== null) {
      if (statement.init.type === 'VariableDeclaration') {
        walkVariableDeclaration(environment, statement.init, state);
      } else {
        inspectExpression(environment, statement.init, state);
      }
    }
    inspectExpression(environment, statement.test, state);
    inspectExpression(environment, statement.update, state);
  } else if (statement.type === 'ForInStatement' || statement.type === 'ForOfStatement') {
    inspectExpression(environment, statement.right, state);
  } else {
    inspectExpression(environment, statement.test, state);
  }
  const base = cloneState(state);
  const bodyResult = walkStatement(environment, statement.body, cloneState(base), exempt);
  if (statement.type === 'DoWhileStatement') return bodyResult;
  return mergeStates(base, bodyResult);
}

function walkStatement(
  environment: AnalysisEnvironment,
  statement: ESTree.Node,
  state: FlowState,
  exempt: boolean
): FlowState | null {
  switch (statement.type) {
    case 'BlockStatement':
      return walkStatements(environment, statement.body, state, exempt);
    case 'ExpressionStatement':
      inspectExpression(environment, statement.expression, state);
      return state;
    case 'VariableDeclaration':
      return walkVariableDeclaration(environment, statement, state);
    case 'ReturnStatement': {
      inspectExpression(environment, statement.argument, state);
      reportExitIfUnhandled(environment, statement, state, exempt);
      return null;
    }
    case 'ThrowStatement': {
      inspectExpression(environment, statement.argument, state);
      reportExitIfUnhandled(environment, statement, state, exempt);
      return null;
    }
    case 'IfStatement':
      return walkIfStatement(environment, statement, state, exempt);
    case 'TryStatement':
      return walkTryStatement(environment, statement, state, exempt);
    case 'SwitchStatement':
      return walkSwitchStatement(environment, statement, state, exempt);
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement':
    case 'WhileStatement':
    case 'DoWhileStatement':
      return walkLoop(environment, statement, state, exempt);
    case 'LabeledStatement':
      return walkStatement(environment, statement.body, state, exempt);
    case 'WithStatement':
      return walkStatement(environment, statement.body, state, exempt);
    case 'BreakStatement':
    case 'ContinueStatement':
      return null;
    case 'FunctionDeclaration':
    case 'ClassDeclaration':
    case 'EmptyStatement':
    case 'DebuggerStatement':
      return state;
    default:
      return state;
  }
}

function enclosingFunction(node: ESTree.Node): FunctionNode | ESTree.Program {
  let current: ESTree.Node | null = node.parent;
  while (current !== null) {
    if (isFunctionNode(current) || current.type === 'Program') return current;
    current = current.parent;
  }
  throw new Error('Expected an enclosing function or program');
}

function collectAliases(
  environment: AnalysisEnvironment,
  root: ESTree.Node,
  statusAliases: Set<string>,
  bodyAliases: Set<string>
): void {
  const visit = (node: ESTree.Node): void => {
    if (isFunctionNode(node)) return;
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
      if (node.init !== null) {
        const init = unwrap(node.init);
        if (init.type === 'MemberExpression' && memberPropertyName(init) === 'status') {
          if (isResponseIdentifier(environment, init.object as ESTree.Node)) {
            statusAliases.add(node.id.name);
          }
        } else if (init.type === 'MemberExpression' && memberPropertyName(init) === 'body') {
          if (isResponseIdentifier(environment, init.object as ESTree.Node)) {
            bodyAliases.add(node.id.name);
          }
        }
      }
    } else if (
      node.type === 'VariableDeclarator' &&
      node.id.type === 'ObjectPattern' &&
      node.init !== null &&
      isResponseIdentifier(environment, unwrap(node.init))
    ) {
      for (const property of node.id.properties) {
        if (property.type !== 'Property') continue;
        const key = propertyKeyName(property);
        const value = property.value;
        const localName = value.type === 'Identifier' ? value.name : null;
        if (localName === null) continue;
        if (key === 'status') statusAliases.add(localName);
        if (key === 'body') bodyAliases.add(localName);
      }
    }
    const keys = environment.sourceCode.visitorKeys[node.type] ?? [];
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = record[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isNode(item)) visit(item);
        }
      } else if (isNode(child)) {
        visit(child);
      }
    }
  };
  visit(root);
}

function analyzeAssignment(
  sourceCode: SourceCode,
  assignment: TrackedAssignment,
  responseName: string,
  responseVariable: Variable | null,
  report: (node: ESTree.Node) => void
): void {
  const owner = enclosingFunction(assignment.node);
  const statusAliases = new Set<string>();
  const bodyAliases = new Set<string>();
  const environment: AnalysisEnvironment = {
    sourceCode,
    responseName,
    responseVariable,
    statusAliases,
    bodyAliases,
    assignment,
    report,
  };
  collectAliases(
    environment,
    owner.type === 'Program' ? owner : owner.body,
    statusAliases,
    bodyAliases
  );

  const initialState: FlowState = { assigned: false, handled: false };
  if (owner.type === 'Program') {
    walkStatements(environment, owner.body, initialState, false);
  } else if (owner.body.type === 'BlockStatement') {
    walkStatements(environment, owner.body.body, initialState, false);
  } else {
    inspectExpression(environment, owner.body, initialState);
  }
}

/**
 * Require every early return or throw after a fetchWithTimeout response binding to consume,
 * cancel, or transfer the response body so the timeout timer and upstream stream are released.
 */
export const requireResponseBodyTeardownRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require fetchWithTimeout response bodies to be consumed, cancelled, or transferred before early returns or throws so the timeout timer and upstream stream are released.',
    },
    messages: {
      requireResponseBodyTeardown:
        'Consume, cancel, or transfer the response body before this exit from a fetchWithTimeout response; otherwise its timeout timer and upstream body stream stay armed. Await response.json()/response.body?.cancel() or return the response.',
    },
  },
  createOnce(context) {
    const reported = new Set<ESTree.Node>();
    const report = (node: ESTree.Node): void => {
      if (reported.has(node)) return;
      reported.add(node);
      context.report({ node, messageId: 'requireResponseBodyTeardown' });
    };
    const handleDeclarator = (node: ESTree.VariableDeclarator): void => {
      if (node.id.type !== 'Identifier' || node.init === null) return;
      if (!isAwaitedTrackedFetchCall(context.sourceCode, node.init)) return;
      const variable = declaredVariable(context.sourceCode, node.id);
      analyzeAssignment(
        context.sourceCode,
        { kind: 'declarator', node },
        node.id.name,
        variable,
        report
      );
    };
    const handleAssignment = (node: ESTree.AssignmentExpression): void => {
      if (node.operator !== '=' || node.left.type !== 'Identifier') return;
      if (!isAwaitedTrackedFetchCall(context.sourceCode, node.right)) return;
      const variable = resolveVariable(context.sourceCode, node.left);
      analyzeAssignment(
        context.sourceCode,
        { kind: 'assignment', node },
        node.left.name,
        variable,
        report
      );
    };
    return {
      VariableDeclarator: handleDeclarator,
      AssignmentExpression: handleAssignment,
    };
  },
});
