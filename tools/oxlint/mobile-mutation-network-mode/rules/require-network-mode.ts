import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const TANSTACK_QUERY_MODULE = '@tanstack/react-query';
const SETTLE_WHILE_OFFLINE_MODULE = '@/lib/query/settle-while-offline';
const MUTATE_WHILE_OFFLINE = 'MUTATE_WHILE_OFFLINE';
const ONLINE_NETWORK_MODE = 'online';

type Node = ESTree.Node;
type Expression = ESTree.Expression;

type ImportBinding = {
  kind: 'import';
  source: string;
  imported: string;
  typeOnly: boolean;
};
type VariableBinding = { kind: 'variable'; init: Expression | null };
type FunctionBinding = { kind: 'function'; node: Node };
type OtherBinding = { kind: 'other' };
type Binding = ImportBinding | VariableBinding | FunctionBinding | OtherBinding;

const bindingCache = new WeakMap<object, Binding>();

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

function isNode(value: unknown): value is Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { type: unknown }).type === 'string'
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

function nonComputedPropertyKeyName(property: ESTree.ObjectProperty): string | null {
  const key = property.key as ESTree.Node;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function isFunctionNode(node: Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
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

function importBindingForVariable(variable: Variable): ImportBinding | null {
  for (const definition of variable.defs) {
    if (definition.type !== 'ImportBinding') continue;
    if (definition.parent?.type !== 'ImportDeclaration') continue;
    const source = definition.parent.source.value;
    if (typeof source !== 'string') continue;
    const declaration = definition.parent as {
      readonly importKind?: string;
    };
    const node = definition.node as ESTree.Node;
    let imported: string;
    let specifierTypeOnly = false;
    if (node.type === 'ImportSpecifier') {
      const importedNode = node.imported;
      if (importedNode.type === 'Identifier') {
        imported = importedNode.name;
      } else if (typeof importedNode.value === 'string') {
        imported = importedNode.value;
      } else {
        continue;
      }
      specifierTypeOnly = (node as { readonly importKind?: string }).importKind === 'type';
    } else if (node.type === 'ImportDefaultSpecifier') {
      imported = 'default';
    } else if (node.type === 'ImportNamespaceSpecifier') {
      imported = '*';
    } else {
      continue;
    }
    return {
      kind: 'import',
      source,
      imported,
      typeOnly: declaration.importKind === 'type' || specifierTypeOnly,
    };
  }
  return null;
}

function bindingForVariable(variable: Variable): Binding {
  const cached = bindingCache.get(variable);
  if (cached !== undefined) return cached;
  const imported = importBindingForVariable(variable);
  if (imported !== null) {
    bindingCache.set(variable, imported);
    return imported;
  }
  let binding: Binding = { kind: 'other' };
  for (const definition of variable.defs) {
    if (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
      const id = definition.node.id;
      binding =
        id.type === 'Identifier'
          ? { kind: 'variable', init: definition.node.init }
          : { kind: 'other' };
      break;
    }
    if (
      definition.type === 'FunctionName' &&
      isNode(definition.node) &&
      isFunctionNode(definition.node)
    ) {
      binding = { kind: 'function', node: definition.node };
      break;
    }
  }
  bindingCache.set(variable, binding);
  return binding;
}

function resolveBinding(
  identifier: ESTree.IdentifierReference,
  sourceCode: SourceCode
): Binding | null {
  const variable = resolveVariable(sourceCode, identifier);
  return variable === null ? null : bindingForVariable(variable);
}

function variableDeclarator(variable: Variable): ESTree.VariableDeclarator | null {
  if (variable.defs.length !== 1) return null;
  const [definition] = variable.defs;
  return definition?.type === 'Variable' && definition.node.type === 'VariableDeclarator'
    ? definition.node
    : null;
}

function isStableConstVariable(variable: Variable, declarator: ESTree.VariableDeclarator): boolean {
  return (
    declarator.parent.type === 'VariableDeclaration' &&
    declarator.parent.kind === 'const' &&
    variable.references.every(reference => reference.init || !reference.isWrite())
  );
}

function stableConstVariable(
  identifier: ESTree.IdentifierReference,
  sourceCode: SourceCode
): { variable: Variable; init: Expression } | null {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null) return null;
  const declarator = variableDeclarator(variable);
  if (
    declarator === null ||
    declarator.id.type !== 'Identifier' ||
    declarator.init === null ||
    !isStableConstVariable(variable, declarator)
  ) {
    return null;
  }
  return { variable, init: declarator.init };
}

function isGlobalUndefined(
  identifier: ESTree.IdentifierReference,
  sourceCode: SourceCode
): boolean {
  if (identifier.name !== 'undefined') return false;
  const variable = resolveVariable(sourceCode, identifier);
  return variable === null || variable.defs.length === 0;
}

function staticStringValue(
  expression: Expression,
  sourceCode: SourceCode,
  visitedVariables: Set<Variable>
): string | null {
  const value = unwrap(expression);
  switch (value.type) {
    case 'Literal':
      if (typeof value.value === 'string') return value.value;
      if (
        typeof value.value === 'number' ||
        typeof value.value === 'boolean' ||
        typeof value.value === 'bigint' ||
        value.value === null
      ) {
        return String(value.value);
      }
      return null;
    case 'TemplateLiteral': {
      let result = '';
      for (let index = 0; index < value.quasis.length; index += 1) {
        const quasi = value.quasis[index];
        if (quasi === undefined) return null;
        result += quasi.value.cooked ?? quasi.value.raw;
        if (index < value.expressions.length) {
          const expressionNode = value.expressions[index];
          if (expressionNode === undefined) return null;
          const part = staticStringValue(
            expressionNode as Expression,
            sourceCode,
            visitedVariables
          );
          if (part === null) return null;
          result += part;
        }
      }
      return result;
    }
    case 'Identifier': {
      if (isGlobalUndefined(value, sourceCode)) return 'undefined';
      const resolved = stableConstVariable(value, sourceCode);
      if (resolved === null || visitedVariables.has(resolved.variable)) return null;
      visitedVariables.add(resolved.variable);
      try {
        return staticStringValue(resolved.init, sourceCode, visitedVariables);
      } finally {
        visitedVariables.delete(resolved.variable);
      }
    }
    default:
      return null;
  }
}

function isStaticallyTruthy(
  expression: Expression,
  sourceCode: SourceCode,
  visitedVariables: Set<Variable>
): boolean {
  const value = unwrap(expression);
  if (value.type === 'Literal') return Boolean(value.value);
  if (value.type === 'TemplateLiteral') {
    const text = staticStringValue(value, sourceCode, visitedVariables);
    return text !== null && text.length > 0;
  }
  if (value.type === 'Identifier') {
    if (isGlobalUndefined(value, sourceCode)) return false;
    const resolved = stableConstVariable(value, sourceCode);
    if (resolved === null || visitedVariables.has(resolved.variable)) return false;
    visitedVariables.add(resolved.variable);
    try {
      return isStaticallyTruthy(resolved.init, sourceCode, visitedVariables);
    } finally {
      visitedVariables.delete(resolved.variable);
    }
  }
  return false;
}

function isTanStackUseMutationCallee(callee: Expression, sourceCode: SourceCode): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') {
    const binding = resolveBinding(target, sourceCode);
    return (
      binding !== null &&
      binding.kind === 'import' &&
      !binding.typeOnly &&
      binding.source === TANSTACK_QUERY_MODULE &&
      binding.imported === 'useMutation'
    );
  }
  if (target.type === 'MemberExpression' && memberPropertyName(target) === 'useMutation') {
    const object = unwrap(target.object as Expression);
    if (object.type !== 'Identifier') return false;
    const binding = resolveBinding(object, sourceCode);
    return (
      binding !== null &&
      binding.kind === 'import' &&
      !binding.typeOnly &&
      binding.source === TANSTACK_QUERY_MODULE &&
      binding.imported === '*'
    );
  }
  return false;
}

function firstArgument(call: { arguments?: readonly unknown[] }): Expression | null {
  const first = call.arguments?.[0];
  if (first === null || first === undefined || typeof first !== 'object') return null;
  if ((first as { type?: string }).type === 'SpreadElement') return null;
  return first as Expression;
}

function collectReturnStatements(node: unknown, returns: Node[]): void {
  if (node === null || node === undefined || typeof node !== 'object') return;
  const current = node as { type?: string } & Record<string, unknown>;
  if (current.type === 'ReturnStatement') {
    returns.push(current as unknown as Node);
    return;
  }
  if (isNode(current) && isFunctionNode(current)) return;
  if (typeof current.type === 'string' && current.type.startsWith('TS')) return;

  for (const [key, value] of Object.entries(current)) {
    if (
      key === 'parent' ||
      key === 'loc' ||
      key === 'range' ||
      key === 'start' ||
      key === 'end' ||
      key === 'type' ||
      key === 'typeAnnotation' ||
      key === 'typeArguments' ||
      key === 'typeParameters' ||
      key === 'returnType'
    ) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) collectReturnStatements(item, returns);
    } else if (value !== null && typeof value === 'object') {
      collectReturnStatements(value, returns);
    }
  }
}

type Flow = {
  fallsThrough: boolean;
  abrupt: boolean;
  breaks: Set<string | null>;
  continues: Set<string | null>;
  hangs: boolean;
};

function emptyFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    fallsThrough: false,
    abrupt: false,
    breaks: new Set<string | null>(),
    continues: new Set<string | null>(),
    hangs: false,
    ...overrides,
  };
}

function flowBelow(): Flow {
  return emptyFlow({ fallsThrough: true });
}

function unionFlows(left: Flow, right: Flow): Flow {
  const breaks = new Set(left.breaks);
  for (const target of right.breaks) breaks.add(target);
  const continues = new Set(left.continues);
  for (const target of right.continues) continues.add(target);
  return {
    fallsThrough: left.fallsThrough || right.fallsThrough,
    abrupt: left.abrupt || right.abrupt,
    breaks,
    continues,
    hangs: left.hangs || right.hangs,
  };
}

function composeSequence(previous: Flow, next: Flow): Flow {
  const breaks = new Set(previous.breaks);
  for (const target of next.breaks) breaks.add(target);
  const continues = new Set(previous.continues);
  for (const target of next.continues) continues.add(target);
  return {
    fallsThrough: previous.fallsThrough && next.fallsThrough,
    abrupt: previous.abrupt || (previous.fallsThrough && next.abrupt),
    breaks,
    continues,
    hangs: previous.hangs || (previous.fallsThrough && next.hangs),
  };
}

function composeFinally(previous: Flow, finalizer: Flow): Flow {
  const breaks = new Set(finalizer.breaks);
  const continues = new Set(finalizer.continues);
  if (finalizer.fallsThrough) {
    for (const target of previous.breaks) breaks.add(target);
    for (const target of previous.continues) continues.add(target);
  }
  return {
    fallsThrough: finalizer.fallsThrough && previous.fallsThrough,
    abrupt: finalizer.abrupt || (finalizer.fallsThrough && previous.abrupt),
    breaks,
    continues,
    hangs: finalizer.hangs || previous.hangs,
  };
}

function sequenceFlow(statements: readonly unknown[]): Flow {
  let flow = flowBelow();
  for (const statement of statements) {
    if (!flow.fallsThrough) break;
    if (!isNode(statement)) continue;
    flow = composeSequence(flow, statementFlow(statement));
  }
  return flow;
}

function consumeLoopTargets(
  targets: Set<string | null>,
  label: string | null
): { consumed: boolean; remaining: Set<string | null> } {
  const remaining = new Set(targets);
  const consumedNull = remaining.delete(null);
  const consumedLabel = label !== null && remaining.delete(label);
  return { consumed: consumedNull || consumedLabel, remaining };
}

function loopFlow(testAlwaysTrue: boolean, body: Node, label: string | null): Flow {
  const bodyFlow = statementFlow(body);
  const breakResult = consumeLoopTargets(bodyFlow.breaks, label);
  const continueResult = consumeLoopTargets(bodyFlow.continues, label);
  if (!testAlwaysTrue) {
    return {
      fallsThrough: true,
      abrupt: bodyFlow.abrupt,
      breaks: breakResult.remaining,
      continues: continueResult.remaining,
      hangs: bodyFlow.hangs,
    };
  }
  if (breakResult.consumed) {
    return {
      fallsThrough: true,
      abrupt: bodyFlow.abrupt,
      breaks: breakResult.remaining,
      continues: continueResult.remaining,
      hangs: bodyFlow.hangs || bodyFlow.fallsThrough || continueResult.consumed,
    };
  }
  return {
    fallsThrough: false,
    abrupt: bodyFlow.abrupt,
    breaks: breakResult.remaining,
    continues: continueResult.remaining,
    hangs: bodyFlow.hangs || bodyFlow.fallsThrough || continueResult.consumed,
  };
}

function doWhileFlow(testAlwaysTrue: boolean, body: Node, label: string | null): Flow {
  const bodyFlow = statementFlow(body);
  const breakResult = consumeLoopTargets(bodyFlow.breaks, label);
  const continueResult = consumeLoopTargets(bodyFlow.continues, label);
  const reachesTest = bodyFlow.fallsThrough || continueResult.consumed;
  return {
    fallsThrough: breakResult.consumed || (reachesTest && !testAlwaysTrue),
    abrupt: bodyFlow.abrupt,
    breaks: breakResult.remaining,
    continues: continueResult.remaining,
    hangs: bodyFlow.hangs || (reachesTest && testAlwaysTrue),
  };
}

function switchFlow(node: ESTree.SwitchStatement): Flow {
  let following = flowBelow();
  let entries: Flow | null = null;
  for (let index = node.cases.length - 1; index >= 0; index -= 1) {
    const clause = node.cases[index];
    if (clause === undefined) continue;
    const consequent = sequenceFlow(clause.consequent);
    let clauseFlow = composeSequence(consequent, following);
    const breaks = new Set(clauseFlow.breaks);
    if (breaks.delete(null)) {
      clauseFlow = { ...clauseFlow, fallsThrough: true, breaks };
    } else {
      clauseFlow = { ...clauseFlow, breaks };
    }
    entries = entries === null ? clauseFlow : unionFlows(entries, clauseFlow);
    following = clauseFlow;
  }
  const hasDefault = node.cases.some(clause => clause.test === null);
  if (!hasDefault) {
    return entries === null ? flowBelow() : unionFlows(entries, flowBelow());
  }
  return entries ?? flowBelow();
}

function tryFlow(node: ESTree.TryStatement): Flow {
  const blockFlow = statementFlow(node.block);
  const handlerFlow = node.handler === null ? null : statementFlow(node.handler.body);
  let flow = handlerFlow === null ? blockFlow : unionFlows(blockFlow, handlerFlow);
  if (node.finalizer !== null) {
    flow = composeFinally(flow, statementFlow(node.finalizer));
  }
  return flow;
}

function labeledStatementFlow(node: ESTree.LabeledStatement): Flow {
  const label = node.label.name;
  const body = node.body;
  let bodyFlow: Flow;
  if (body.type === 'WhileStatement') {
    bodyFlow = loopFlow(isAlwaysTruthy(body.test), body.body, label);
  } else if (body.type === 'DoWhileStatement') {
    bodyFlow = doWhileFlow(isAlwaysTruthy(body.test), body.body, label);
  } else if (body.type === 'ForStatement') {
    bodyFlow = loopFlow(body.test === null || isAlwaysTruthy(body.test), body.body, label);
  } else if (body.type === 'ForOfStatement' || body.type === 'ForInStatement') {
    bodyFlow = loopFlow(false, body.body, label);
  } else {
    bodyFlow = statementFlow(body);
  }
  const breaks = new Set(bodyFlow.breaks);
  const exited = breaks.delete(label);
  return {
    fallsThrough: bodyFlow.fallsThrough || exited,
    abrupt: bodyFlow.abrupt,
    breaks,
    continues: bodyFlow.continues,
    hangs: bodyFlow.hangs,
  };
}

function isAlwaysTruthy(expression: Expression): boolean {
  const value = unwrap(expression);
  if (value.type === 'Literal') return Boolean(value.value);
  return false;
}

function statementFlow(node: Node): Flow {
  switch (node.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
      return emptyFlow({ abrupt: true });
    case 'BreakStatement':
      return emptyFlow({ breaks: new Set<string | null>([node.label?.name ?? null]) });
    case 'ContinueStatement':
      return emptyFlow({ continues: new Set<string | null>([node.label?.name ?? null]) });
    case 'BlockStatement':
      return sequenceFlow(node.body);
    case 'IfStatement': {
      const consequent = statementFlow(node.consequent);
      const alternate =
        node.alternate === null || node.alternate === undefined
          ? flowBelow()
          : statementFlow(node.alternate);
      return unionFlows(consequent, alternate);
    }
    case 'LabeledStatement':
      return labeledStatementFlow(node);
    case 'WhileStatement':
      return loopFlow(isAlwaysTruthy(node.test), node.body, null);
    case 'DoWhileStatement':
      return doWhileFlow(isAlwaysTruthy(node.test), node.body, null);
    case 'ForStatement':
      return loopFlow(node.test === null || isAlwaysTruthy(node.test), node.body, null);
    case 'ForOfStatement':
    case 'ForInStatement':
      return loopFlow(false, node.body, null);
    case 'SwitchStatement':
      return switchFlow(node);
    case 'TryStatement':
      return tryFlow(node);
    default:
      return flowBelow();
  }
}

function flowTerminates(flow: Flow): boolean {
  return (
    flow.abrupt &&
    !flow.fallsThrough &&
    flow.breaks.size === 0 &&
    flow.continues.size === 0 &&
    !flow.hangs
  );
}

function isExplicitNetworkModeValue(
  expression: Expression,
  sourceCode: SourceCode,
  visitedVariables: Set<Variable>
): boolean {
  const value = unwrap(expression);
  if (value.type === 'Identifier') {
    if (isGlobalUndefined(value, sourceCode)) return false;
    const resolved = stableConstVariable(value, sourceCode);
    if (resolved === null || visitedVariables.has(resolved.variable)) return false;
    visitedVariables.add(resolved.variable);
    try {
      return isExplicitNetworkModeValue(resolved.init, sourceCode, visitedVariables);
    } finally {
      visitedVariables.delete(resolved.variable);
    }
  }
  if (value.type === 'Literal') {
    if (value.value === null || value.value === undefined) return false;
    if (value.value === ONLINE_NETWORK_MODE) return false;
    return true;
  }
  if (value.type === 'TemplateLiteral') {
    const text = staticStringValue(value, sourceCode, visitedVariables);
    if (text === null) return false;
    return text !== ONLINE_NETWORK_MODE;
  }
  if (value.type === 'UnaryExpression' && value.operator === 'void') return false;
  if (value.type === 'ConditionalExpression') {
    return (
      isExplicitNetworkModeValue(value.consequent, sourceCode, visitedVariables) &&
      isExplicitNetworkModeValue(value.alternate, sourceCode, visitedVariables)
    );
  }
  if (value.type === 'LogicalExpression') {
    if (value.operator === '||' || value.operator === '??') {
      return (
        isExplicitNetworkModeValue(value.left, sourceCode, visitedVariables) &&
        isExplicitNetworkModeValue(value.right, sourceCode, visitedVariables)
      );
    }
    if (value.operator === '&&') {
      return (
        isStaticallyTruthy(value.left, sourceCode, visitedVariables) &&
        isExplicitNetworkModeValue(value.right, sourceCode, visitedVariables)
      );
    }
  }
  return true;
}

function functionReturnsNetworkMode(
  fn: Node,
  sourceCode: SourceCode,
  visited: Set<object>,
  supplied: boolean
): boolean {
  const callable = fn as Node & { async?: boolean; generator?: boolean };
  if (callable.async || callable.generator) return false;
  if (visited.has(fn)) return false;
  visited.add(fn);
  try {
    const body = (fn as { body?: unknown }).body;
    if (body === null || body === undefined || typeof body !== 'object') return false;
    const bodyNode = body as Node;
    if (bodyNode.type !== 'BlockStatement') {
      return networkModeAfterSpread(bodyNode as Expression, supplied, sourceCode, visited);
    }
    const returns: Node[] = [];
    collectReturnStatements(bodyNode, returns);
    if (returns.length === 0) return false;
    if (!flowTerminates(sequenceFlow(bodyNode.body))) return false;
    return returns.every(returned => {
      const argument = (returned as { argument?: unknown }).argument;
      return (
        argument !== null &&
        argument !== undefined &&
        typeof argument === 'object' &&
        networkModeAfterSpread(argument as Expression, supplied, sourceCode, visited)
      );
    });
  } finally {
    visited.delete(fn);
  }
}

function optionsCallNetworkModeAfterSpread(
  call: ESTree.CallExpression,
  supplied: boolean,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  const first = call.arguments?.[0];
  if (first === undefined || first === null) return supplied;
  if (!isNode(first) || first.type === 'SpreadElement') return false;
  const options = unwrap(first as Expression);
  if (options.type === 'Identifier' && isGlobalUndefined(options, sourceCode)) return supplied;
  return networkModeAfterSpread(options, supplied, sourceCode, visited);
}

function callNetworkModeAfterSpread(
  call: ESTree.CallExpression,
  supplied: boolean,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  const callee = unwrap(call.callee);
  if (callee.type === 'MemberExpression') {
    if (memberPropertyName(callee) === 'mutationOptions') {
      return optionsCallNetworkModeAfterSpread(call, supplied, sourceCode, visited);
    }
  }
  if (callee.type === 'Identifier') {
    if (callee.name === 'withOrganization') {
      return optionsCallNetworkModeAfterSpread(call, supplied, sourceCode, visited);
    }
    const binding = resolveBinding(callee, sourceCode);
    if (binding !== null && binding.kind === 'function') {
      return functionReturnsNetworkMode(binding.node, sourceCode, visited, supplied);
    }
    if (binding !== null && binding.kind === 'variable' && binding.init !== null) {
      const init = unwrap(binding.init);
      if (init.type === 'FunctionExpression' || init.type === 'ArrowFunctionExpression') {
        return functionReturnsNetworkMode(init, sourceCode, visited, supplied);
      }
    }
  }
  return false;
}

function networkModeAfterSpread(
  expression: Expression,
  supplied: boolean,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  const target = unwrap(expression);
  if (visited.has(target)) return false;
  visited.add(target);
  try {
    switch (target.type) {
      case 'ObjectExpression':
        return objectNetworkModeAfterSpread(target, supplied, sourceCode, visited);
      case 'Identifier': {
        const binding = resolveBinding(target, sourceCode);
        if (binding === null) return false;
        if (binding.kind === 'import') {
          return (
            !binding.typeOnly &&
            binding.source === SETTLE_WHILE_OFFLINE_MODULE &&
            binding.imported === MUTATE_WHILE_OFFLINE
          );
        }
        if (binding.kind === 'variable' && binding.init !== null) {
          return networkModeAfterSpread(binding.init, supplied, sourceCode, visited);
        }
        return false;
      }
      case 'ConditionalExpression':
        return (
          networkModeAfterSpread(target.consequent, supplied, sourceCode, visited) &&
          networkModeAfterSpread(target.alternate, supplied, sourceCode, visited)
        );
      case 'LogicalExpression':
        if (target.operator === '||' || target.operator === '??') {
          return (
            networkModeAfterSpread(target.left, supplied, sourceCode, visited) &&
            networkModeAfterSpread(target.right, supplied, sourceCode, visited)
          );
        }
        if (target.operator === '&&') {
          // A falsy left operand spreads nothing and preserves the current mode.
          if (!supplied) return false;
          return networkModeAfterSpread(target.right, supplied, sourceCode, visited);
        }
        return false;
      case 'CallExpression':
        return callNetworkModeAfterSpread(target, supplied, sourceCode, visited);
      default:
        // Unknown spread expressions may override networkMode.
        return false;
    }
  } finally {
    visited.delete(target);
  }
}

function objectNetworkModeAfterSpread(
  object: ESTree.ObjectExpression,
  supplied: boolean,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  let current = supplied;
  const visitedVariables = new Set<Variable>();
  for (const property of object.properties) {
    if (property.type === 'SpreadElement') {
      current = networkModeAfterSpread(property.argument, current, sourceCode, visited);
      continue;
    }
    if (property.type !== 'Property') continue;
    let keyName: string | null;
    if (property.computed) {
      keyName = staticStringValue(property.key as Expression, sourceCode, visitedVariables);
      if (keyName === null) {
        // An unknown computed key may name networkMode, so fail closed.
        current = false;
        continue;
      }
    } else {
      keyName = nonComputedPropertyKeyName(property);
    }
    if (keyName !== 'networkMode') continue;
    current = isExplicitNetworkModeValue(
      property.value as Expression,
      sourceCode,
      visitedVariables
    );
  }
  return current;
}

function suppliesNetworkMode(
  expression: Expression,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  return networkModeAfterSpread(expression, false, sourceCode, visited);
}

/**
 * Require every useMutation() call in guarded mobile modules to configure an
 * explicit offline-settling networkMode (not null or 'online') so a write never
 * pauses indefinitely while the connectivity manager reports offline.
 */
export const requireNetworkModeRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        "Require an explicit offline-settling networkMode (not null or 'online') on useMutation() options in mobile modules; spread MUTATE_WHILE_OFFLINE or set networkMode directly.",
    },
    messages: {
      missingNetworkMode:
        "Set an explicit networkMode other than 'online' on this useMutation() call (for example spread MUTATE_WHILE_OFFLINE from @/lib/query/settle-while-offline) so the write settles while the device reports offline.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const { sourceCode } = context;
        if (!isTanStackUseMutationCallee(node.callee, sourceCode)) return;
        const options = firstArgument(node);
        if (options !== null && suppliesNetworkMode(options, sourceCode, new Set<object>())) return;
        context.report({ node, messageId: 'missingNetworkMode' });
      },
    };
  },
});
