import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

type VisitorKeys = Readonly<Record<string, readonly string[]>>;
type ReturnStatement = ESTree.ReturnStatement;

const CONSUMING_METHODS = new Set([
  'json',
  'text',
  'arrayBuffer',
  'bytes',
  'blob',
  'formData',
  'getReader',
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
    'type' in value &&
    typeof (value as { type: unknown }).type === 'string'
  );
}

function nodeContains(outer: ESTree.Node, inner: ESTree.Node): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}

/** The statement list directly owned by a block-like node, if any. */
function statementListOf(node: ESTree.Node): readonly ESTree.Statement[] | null {
  if (node.type === 'BlockStatement' || node.type === 'Program') {
    return node.body as readonly ESTree.Statement[];
  }
  if (node.type === 'SwitchCase') return node.consequent;
  return null;
}

function isFunctionNode(node: ESTree.Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function enclosingFunctionOrProgram(node: ESTree.Node): ESTree.Node | null {
  let current = node.parent;
  while (current != null) {
    if (isFunctionNode(current) || current.type === 'Program') return current;
    current = current.parent;
  }
  return null;
}

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

function isIdentifierNamed(expression: ESTree.Expression, name: string): boolean {
  const target = unwrap(expression);
  return target.type === 'Identifier' && target.name === name;
}

function isResponseBodyMember(expression: ESTree.Expression, name: string): boolean {
  const target = unwrap(expression);
  return (
    target.type === 'MemberExpression' &&
    memberPropertyName(target) === 'body' &&
    isIdentifierNamed(target.object as ESTree.Expression, name)
  );
}

/** Whether the expression is exactly the response variable or its `body` stream. */
function isResponseReference(expression: ESTree.Expression, name: string): boolean {
  return isIdentifierNamed(expression, name) || isResponseBodyMember(expression, name);
}

function isTrackedFetchCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') {
    return target.name === 'fetch' || target.name === 'fetchWithTimeout';
  }
  if (target.type === 'MemberExpression') {
    if (memberPropertyName(target) !== 'fetch') return false;
    return isIdentifierNamed(target.object as ESTree.Expression, 'globalThis');
  }
  return false;
}

function isAwaitedTrackedFetch(expression: ESTree.Expression | null): boolean {
  if (expression === null) return false;
  const awaited = unwrap(expression);
  if (awaited.type !== 'AwaitExpression') return false;
  const call = unwrap(awaited.argument);
  return call.type === 'CallExpression' && isTrackedFetchCallee(call.callee);
}

function callReceivesResponse(
  node: ESTree.CallExpression | ESTree.NewExpression,
  name: string
): boolean {
  return node.arguments.some(argument => {
    if (argument.type === 'SpreadElement') {
      return isResponseReference(argument.argument, name);
    }
    return isResponseReference(argument, name);
  });
}

function isDisposalCallee(callee: ESTree.Expression, name: string): boolean {
  const target = unwrap(callee);
  if (target.type !== 'MemberExpression') return false;
  const property = memberPropertyName(target);
  if (property === null) return false;
  const object = unwrap(target.object as ESTree.Expression);
  if (object.type === 'Identifier' && object.name === name) {
    return CONSUMING_METHODS.has(property);
  }
  if (isResponseBodyMember(object, name)) {
    return property === 'cancel' || CONSUMING_METHODS.has(property);
  }
  return false;
}

function isDisposalCall(node: ESTree.Node, name: string): boolean {
  if (node.type !== 'CallExpression') return false;
  return isDisposalCallee(node.callee, name) || callReceivesResponse(node, name);
}

type WalkOptions = {
  readonly skipNestedFunctions?: boolean;
  readonly skipSubtree?: (node: ESTree.Node) => boolean;
};

function walk(
  root: ESTree.Node,
  visitorKeys: VisitorKeys,
  visit: (node: ESTree.Node) => void,
  options: WalkOptions = {}
): void {
  const stack: ESTree.Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) break;
    if (node !== root && options.skipNestedFunctions === true && isFunctionNode(node)) continue;
    if (node !== root && options.skipSubtree?.(node) === true) continue;
    visit(node);
    const keys = visitorKeys[node.type] ?? [];
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = record[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isNode(item)) stack.push(item);
        }
      } else if (isNode(child)) {
        stack.push(child);
      }
    }
  }
}

function containsDisposal(root: ESTree.Node, name: string, visitorKeys: VisitorKeys): boolean {
  return containsDisposalAfter(root, -Infinity, name, visitorKeys);
}

function containsDisposalAfter(
  root: ESTree.Node,
  minStart: number,
  name: string,
  visitorKeys: VisitorKeys
): boolean {
  let found = false;
  walk(
    root,
    visitorKeys,
    node => {
      if (!found && node.start >= minStart && isDisposalCall(node, name)) found = true;
    },
    { skipNestedFunctions: true }
  );
  return found;
}

function blockAlwaysDisposes(
  block: ESTree.BlockStatement,
  name: string,
  visitorKeys: VisitorKeys
): boolean {
  for (const statement of block.body) {
    if (statementAlwaysDisposes(statement, name, visitorKeys)) return true;
    if (statementTerminates(statement)) return false;
  }
  return false;
}

/**
 * Whether every path that completes this statement without exiting the
 * enclosing function has disposed the response before completing.
 */
function statementAlwaysDisposes(
  node: ESTree.Node,
  name: string,
  visitorKeys: VisitorKeys
): boolean {
  switch (node.type) {
    case 'ExpressionStatement':
    case 'VariableDeclaration':
    case 'ReturnStatement':
      return containsDisposal(node, name, visitorKeys);
    case 'BlockStatement':
      return blockAlwaysDisposes(node, name, visitorKeys);
    case 'IfStatement': {
      if (node.alternate === null) return false;
      const consequentTerminates = statementTerminates(node.consequent);
      const alternateTerminates = statementTerminates(node.alternate);
      if (consequentTerminates && alternateTerminates) return false;
      if (consequentTerminates) {
        return statementAlwaysDisposes(node.alternate, name, visitorKeys);
      }
      if (alternateTerminates) {
        return statementAlwaysDisposes(node.consequent, name, visitorKeys);
      }
      return (
        statementAlwaysDisposes(node.consequent, name, visitorKeys) &&
        statementAlwaysDisposes(node.alternate, name, visitorKeys)
      );
    }
    case 'TryStatement':
      if (statementAlwaysDisposes(node.block, name, visitorKeys)) return true;
      return node.finalizer !== null && containsDisposal(node.finalizer, name, visitorKeys);
    case 'LabeledStatement':
      return statementAlwaysDisposes(node.body, name, visitorKeys);
    default:
      return false;
  }
}

/**
 * Like `statementAlwaysDisposes`, but only counts disposals that occur after
 * `assignmentNode` has finished executing. Statements that merely contain the
 * assignment and cancel an older binding do not cover the newly fetched body.
 */
function statementAlwaysDisposesAfter(
  node: ESTree.Node,
  assignmentNode: ESTree.Node,
  name: string,
  visitorKeys: VisitorKeys
): boolean {
  if (!nodeContains(node, assignmentNode)) {
    if (node.end <= assignmentNode.start) return false;
    return statementAlwaysDisposes(node, name, visitorKeys);
  }
  switch (node.type) {
    case 'BlockStatement':
      return statementListAlwaysDisposesAfter(node.body, assignmentNode, name, visitorKeys);
    case 'ExpressionStatement':
    case 'VariableDeclaration':
    case 'ReturnStatement':
      return containsDisposalAfter(node, assignmentNode.end, name, visitorKeys);
    case 'IfStatement': {
      if (nodeContains(node.consequent, assignmentNode)) {
        return (
          statementTerminates(node.consequent) ||
          statementAlwaysDisposesAfter(node.consequent, assignmentNode, name, visitorKeys)
        );
      }
      if (node.alternate !== null && nodeContains(node.alternate, assignmentNode)) {
        return (
          statementTerminates(node.alternate) ||
          statementAlwaysDisposesAfter(node.alternate, assignmentNode, name, visitorKeys)
        );
      }
      if (!nodeContains(node.test, assignmentNode)) return false;
      const consequentTerminates = statementTerminates(node.consequent);
      const alternateTerminates = node.alternate !== null && statementTerminates(node.alternate);
      if (consequentTerminates && alternateTerminates) return false;
      const consequentOk =
        consequentTerminates ||
        statementAlwaysDisposesAfter(node.consequent, assignmentNode, name, visitorKeys);
      const alternateOk =
        alternateTerminates ||
        (node.alternate !== null &&
          statementAlwaysDisposesAfter(node.alternate, assignmentNode, name, visitorKeys));
      return consequentOk && alternateOk;
    }
    case 'TryStatement': {
      if (node.finalizer !== null && nodeContains(node.finalizer, assignmentNode)) {
        return statementAlwaysDisposesAfter(node.finalizer, assignmentNode, name, visitorKeys);
      }
      const finalizerDisposes =
        node.finalizer !== null && containsDisposal(node.finalizer, name, visitorKeys);
      if (node.handler !== null && nodeContains(node.handler, assignmentNode)) {
        return (
          finalizerDisposes ||
          statementAlwaysDisposesAfter(node.handler, assignmentNode, name, visitorKeys)
        );
      }
      if (finalizerDisposes) return true;
      return statementAlwaysDisposesAfter(node.block, assignmentNode, name, visitorKeys);
    }
    case 'LabeledStatement':
      return statementAlwaysDisposesAfter(node.body, assignmentNode, name, visitorKeys);
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement':
    case 'WhileStatement':
    case 'DoWhileStatement':
      return loopDisposesAssignment(node, assignmentNode, name, visitorKeys);
    default:
      return false;
  }
}

function statementListAlwaysDisposesAfter(
  statements: readonly ESTree.Statement[],
  assignmentNode: ESTree.Node,
  name: string,
  visitorKeys: VisitorKeys
): boolean {
  const index = statements.findIndex(statement => nodeContains(statement, assignmentNode));
  const child = statements[index];
  if (child === undefined) return false;
  for (let i = index + 1; i < statements.length; i++) {
    const sibling = statements[i];
    if (sibling === undefined) continue;
    if (statementAlwaysDisposes(sibling, name, visitorKeys)) return true;
    if (statementTerminates(sibling)) break;
  }
  return statementAlwaysDisposesAfter(child, assignmentNode, name, visitorKeys);
}

function isLoopNode(node: ESTree.Node): boolean {
  return (
    node.type === 'ForStatement' ||
    node.type === 'ForInStatement' ||
    node.type === 'ForOfStatement' ||
    node.type === 'WhileStatement' ||
    node.type === 'DoWhileStatement'
  );
}

function loopBodyStatement(loop: ESTree.Node): ESTree.Node | null {
  switch (loop.type) {
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement':
    case 'WhileStatement':
    case 'DoWhileStatement':
      return loop.body as ESTree.Node;
    default:
      return null;
  }
}

function statementTerminatesFlow(node: ESTree.Node): boolean {
  if (
    node.type === 'ReturnStatement' ||
    node.type === 'ThrowStatement' ||
    node.type === 'ContinueStatement' ||
    node.type === 'BreakStatement'
  ) {
    return true;
  }
  if (node.type === 'BlockStatement') {
    const last = node.body.at(-1);
    return last !== undefined && statementTerminatesFlow(last);
  }
  if (node.type === 'IfStatement') {
    return (
      node.alternate !== null &&
      statementTerminatesFlow(node.consequent) &&
      statementTerminatesFlow(node.alternate)
    );
  }
  return false;
}

function loopFallthroughDisposes(
  loop: ESTree.Node,
  assignmentNode: ESTree.Node,
  name: string,
  visitorKeys: VisitorKeys
): boolean {
  const body = loopBodyStatement(loop);
  if (body === null) return false;
  if (body.type !== 'BlockStatement') {
    if (statementAlwaysDisposesAfter(body, assignmentNode, name, visitorKeys)) return true;
    return statementTerminatesFlow(body);
  }
  for (let i = body.body.length - 1; i >= 0; i--) {
    const statement = body.body[i];
    if (statement === undefined) continue;
    if (statementAlwaysDisposesAfter(statement, assignmentNode, name, visitorKeys)) return true;
    if (statementTerminatesFlow(statement)) return true;
    if (nodeContains(statement, assignmentNode)) return false;
  }
  return false;
}

/**
 * Whether a loop that contains the fetch assignment disposes the response on
 * every path that finishes an iteration or leaves the loop, so a return after
 * the loop cannot observe an unread body.
 */
function loopDisposesAssignment(
  loop: ESTree.Node,
  assignmentNode: ESTree.Node,
  name: string,
  visitorKeys: VisitorKeys
): boolean {
  const body = loopBodyStatement(loop);
  if (body === null) return false;
  if (assignmentNode.start < body.start || assignmentNode.end > body.end) return false;
  const exits: ESTree.Node[] = [];
  walk(
    body,
    visitorKeys,
    node => {
      if (node.type === 'ContinueStatement' || node.type === 'BreakStatement') exits.push(node);
    },
    { skipNestedFunctions: true, skipSubtree: isLoopNode }
  );
  for (const exit of exits) {
    if (exit.start <= assignmentNode.end) continue;
    if (nodeGuardedByNullishResponse(exit, name, loop, assignmentNode)) continue;
    if (!disposalDominatesNode(exit, assignmentNode, name, loop, visitorKeys)) return false;
  }
  return loopFallthroughDisposes(loop, assignmentNode, name, visitorKeys);
}

/**
 * Whether a disposal executes on every path that reaches this node. The check
 * walks enclosing blocks so a disposal in a sibling branch that does not
 * contain the node cannot mask an undisposed exit.
 */
function disposalDominatesNode(
  node: ESTree.Node,
  assignmentNode: ESTree.Node,
  name: string,
  stopAt: ESTree.Node | null,
  visitorKeys: VisitorKeys
): boolean {
  if (containsDisposal(node, name, visitorKeys)) return true;
  let child: ESTree.Node = node;
  let parent = node.parent;
  while (parent != null && parent !== stopAt) {
    const statements = statementListOf(parent);
    if (statements !== null) {
      const index = statements.indexOf(child as ESTree.Statement);
      for (let i = index - 1; i >= 0; i--) {
        const sibling = statements[i];
        if (sibling === undefined) continue;
        if (sibling.end <= assignmentNode.start) break;
        if (statementAlwaysDisposesAfter(sibling, assignmentNode, name, visitorKeys)) return true;
      }
    }
    if (
      parent.type === 'TryStatement' &&
      child !== parent.finalizer &&
      parent.finalizer !== null &&
      containsDisposal(parent.finalizer, name, visitorKeys)
    ) {
      return true;
    }
    if (
      parent.type === 'TryStatement' &&
      parent.handler !== null &&
      child === parent.handler &&
      statementAlwaysDisposesAfter(parent.block, assignmentNode, name, visitorKeys)
    ) {
      return true;
    }
    child = parent;
    parent = parent.parent;
  }
  return false;
}

function returnForwardsResponse(node: ReturnStatement, name: string): boolean {
  if (node.argument === null) return false;
  const argument = unwrap(node.argument);
  if (isResponseReference(argument, name)) return true;
  if (argument.type === 'CallExpression' || argument.type === 'NewExpression') {
    return callReceivesResponse(argument, name);
  }
  if (argument.type === 'AwaitExpression') {
    const awaited = unwrap(argument.argument);
    if (isResponseReference(awaited, name)) return true;
    if (awaited.type === 'CallExpression' || awaited.type === 'NewExpression') {
      return callReceivesResponse(awaited, name);
    }
  }
  return false;
}

type NullishBodyTest = 'nullish' | 'nonnullish' | null;

/**
 * Classify how a condition relates to the response body's nullishness.
 * `'nullish'` means a truthy condition proves the body is nullish (safe for
 * the consequent); `'nonnullish'` means a falsy condition proves the body is
 * nullish (safe for the alternate and for code after a terminating guard).
 */
function conditionTestsNullishBody(expression: ESTree.Expression, name: string): NullishBodyTest {
  const target = unwrap(expression);
  if (target.type === 'UnaryExpression' && target.operator === '!') {
    const argument = conditionTestsNullishBody(target.argument, name);
    if (argument === 'nullish') return 'nonnullish';
    if (argument === 'nonnullish') return 'nullish';
    return null;
  }
  if (target.type === 'BinaryExpression') {
    if (
      target.operator !== '==' &&
      target.operator !== '===' &&
      target.operator !== '!=' &&
      target.operator !== '!=='
    ) {
      return null;
    }
    const left = unwrap(target.left);
    const right = unwrap(target.right);
    const leftIsResponse = isResponseBodyMember(left, name) || isIdentifierNamed(left, name);
    const rightIsResponse = isResponseBodyMember(right, name) || isIdentifierNamed(right, name);
    if (!leftIsResponse && !rightIsResponse) return null;
    const other = leftIsResponse ? right : left;
    const otherIsNullish =
      (other.type === 'Literal' && other.value === null) ||
      (other.type === 'Identifier' && other.name === 'undefined') ||
      (other.type === 'UnaryExpression' && other.operator === 'void');
    if (!otherIsNullish) return null;
    return target.operator === '==' || target.operator === '===' ? 'nullish' : 'nonnullish';
  }
  if (target.type === 'LogicalExpression') {
    const left = conditionTestsNullishBody(target.left, name);
    const right = conditionTestsNullishBody(target.right, name);
    if (target.operator === '||') {
      // The expression is true when either side is true, so it only proves the
      // body is nullish if both sides prove that.
      if (left === 'nullish' && right === 'nullish') return 'nullish';
      // The expression is false only when both sides are false, so either
      // side proving the falsy condition means a nullish body is enough.
      if (left === 'nonnullish' || right === 'nonnullish') return 'nonnullish';
      return null;
    }
    if (target.operator === '&&') {
      // Both sides must hold for the expression to be true, so either side
      // proving a nullish body guards the consequent.
      if (left === 'nullish' || right === 'nullish') return 'nullish';
      // False may come from either side, so only both sides proving a
      // non-nullish body makes the alternate safe.
      if (left === 'nonnullish' && right === 'nonnullish') return 'nonnullish';
      return null;
    }
  }
  if (isResponseBodyMember(target, name) || isIdentifierNamed(target, name)) return 'nonnullish';
  return null;
}

function statementTerminates(node: ESTree.Node): boolean {
  if (node.type === 'ReturnStatement' || node.type === 'ThrowStatement') return true;
  if (node.type === 'BlockStatement') {
    const last = node.body.at(-1);
    return last !== undefined && statementTerminates(last);
  }
  if (node.type === 'IfStatement') {
    return (
      node.alternate !== null &&
      statementTerminates(node.consequent) &&
      statementTerminates(node.alternate)
    );
  }
  return false;
}

function precedingNullishGuard(
  statements: readonly ESTree.Statement[],
  statement: ESTree.Node,
  name: string,
  assignmentNode: ESTree.Node
): boolean {
  const index = statements.indexOf(statement as ESTree.Statement);
  if (index <= 0) return false;
  for (let i = index - 1; i >= 0; i--) {
    const candidate = statements[i];
    if (candidate === undefined) continue;
    if (candidate.end <= assignmentNode.start) break;
    // A guard that wraps the fetch assignment ran before the response existed.
    if (candidate.start < assignmentNode.end) continue;
    if (
      candidate.type === 'IfStatement' &&
      conditionTestsNullishBody(candidate.test, name) === 'nonnullish' &&
      statementTerminates(candidate.consequent)
    ) {
      return true;
    }
  }
  return false;
}

function nodeGuardedByNullishResponse(
  node: ESTree.Node,
  name: string,
  stopAt: ESTree.Node | null,
  assignmentNode: ESTree.Node
): boolean {
  let child: ESTree.Node = node;
  let parent = node.parent;
  while (parent != null && parent !== stopAt) {
    if (parent.type === 'IfStatement' && parent.start >= assignmentNode.end) {
      const test = conditionTestsNullishBody(parent.test, name);
      if (child === parent.consequent && test === 'nullish') return true;
      if (child === parent.alternate && test === 'nonnullish') return true;
    }
    const statements = statementListOf(parent);
    if (statements !== null && precedingNullishGuard(statements, child, name, assignmentNode)) {
      return true;
    }
    child = parent;
    parent = parent.parent;
  }
  return false;
}

function returnGuardedByNullishBody(
  node: ReturnStatement,
  name: string,
  owner: ESTree.Node | null,
  assignmentNode: ESTree.Node
): boolean {
  return nodeGuardedByNullishResponse(node, name, owner, assignmentNode);
}

function returnInsideFetchCatch(node: ReturnStatement, assignment: ESTree.Node): boolean {
  const catchClauses: ESTree.Node[] = [];
  let current = assignment.parent;
  while (current != null) {
    if (current.type === 'TryStatement' && current.handler !== null) {
      catchClauses.push(current.handler);
    }
    current = current.parent;
  }
  if (catchClauses.length === 0) return false;
  let ancestor = node.parent;
  while (ancestor != null) {
    if (ancestor.type === 'CatchClause' && catchClauses.includes(ancestor)) return true;
    ancestor = ancestor.parent;
  }
  return false;
}

function disposedInAncestorFinally(
  node: ReturnStatement,
  owner: ESTree.Node | null,
  name: string,
  visitorKeys: VisitorKeys
): boolean {
  let child: ESTree.Node = node;
  let parent = node.parent;
  while (parent != null && parent !== owner) {
    if (
      parent.type === 'TryStatement' &&
      parent.finalizer !== null &&
      child !== parent.finalizer &&
      containsDisposal(parent.finalizer, name, visitorKeys)
    ) {
      return true;
    }
    child = parent;
    parent = parent.parent;
  }
  return false;
}

function caseFallsThrough(switchCase: ESTree.SwitchCase): boolean {
  const last = switchCase.consequent.at(-1);
  return last === undefined || !statementTerminatesFlow(last);
}

/**
 * Whether control flow can reach `returnNode` after executing `assignmentNode`.
 * A return in a sibling branch of the assignment, or in a switch case that
 * cannot be entered after the assignment case, never observes the fetched body.
 */
function isReturnReachableFromAssignment(
  assignmentNode: ESTree.Node,
  returnNode: ESTree.Node
): boolean {
  let child: ESTree.Node = returnNode;
  let parent = returnNode.parent;
  while (parent != null) {
    if (parent.type === 'IfStatement' && nodeContains(parent, assignmentNode)) {
      const inConsequent = nodeContains(parent.consequent, assignmentNode);
      const inAlternate =
        parent.alternate !== null && nodeContains(parent.alternate, assignmentNode);
      const returnInConsequent = nodeContains(parent.consequent, child);
      const returnInAlternate = parent.alternate !== null && nodeContains(parent.alternate, child);
      if (returnInConsequent && inAlternate) return false;
      if (returnInAlternate && inConsequent) return false;
    }
    if (parent.type === 'TryStatement' && nodeContains(parent, assignmentNode)) {
      const inHandler = parent.handler !== null && nodeContains(parent.handler, assignmentNode);
      const inFinalizer =
        parent.finalizer !== null && nodeContains(parent.finalizer, assignmentNode);
      const returnInBlock = nodeContains(parent.block, child);
      const returnInHandler = parent.handler !== null && nodeContains(parent.handler, child);
      if (returnInBlock && (inHandler || inFinalizer)) return false;
      if (returnInHandler && inFinalizer) return false;
    }
    if (parent.type === 'SwitchStatement' && nodeContains(parent, assignmentNode)) {
      const assignmentCase = parent.cases.find(switchCase =>
        nodeContains(switchCase, assignmentNode)
      );
      const returnCase = parent.cases.find(switchCase => nodeContains(switchCase, child));
      if (assignmentCase !== undefined && returnCase !== undefined) {
        if (assignmentCase !== returnCase) {
          const assignmentIndex = parent.cases.indexOf(assignmentCase);
          const returnIndex = parent.cases.indexOf(returnCase);
          if (returnIndex < assignmentIndex) return false;
          for (let i = assignmentIndex; i < returnIndex; i++) {
            const earlierCase = parent.cases[i];
            if (earlierCase !== undefined && !caseFallsThrough(earlierCase)) return false;
          }
        }
      }
    }
    if (isFunctionNode(parent) || parent.type === 'Program') break;
    child = parent;
    parent = parent.parent;
  }
  return true;
}

type FetchAssignment = {
  readonly node: ESTree.Node;
  readonly name: string;
  readonly owner: ESTree.Node | null;
};

/**
 * Require handlers to consume, cancel, forward, or finally-dispose a fetched
 * response body before returning after the fetch assignment.
 */
export const requireDisposalBeforeReturnRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require fetched response bodies to be consumed, cancelled, forwarded, or disposed in a finally block before returning after the fetch assignment.',
    },
    messages: {
      requireDisposalBeforeReturn:
        'Consume, cancel, or forward this fetched response body before returning (for example await response.body?.cancel(), await response.json(), or a disposal helper receiving the response) so the upstream connection is released.',
    },
  },
  createOnce(context) {
    return {
      Program(program) {
        const sourceCode = context.sourceCode;
        const visitorKeys = sourceCode.visitorKeys;
        const assignments: FetchAssignment[] = [];
        const returnsByOwner = new Map<ESTree.Node | null, ReturnStatement[]>();

        walk(program, visitorKeys, node => {
          if (node.type === 'VariableDeclarator') {
            if (node.id.type === 'Identifier' && isAwaitedTrackedFetch(node.init)) {
              assignments.push({
                node,
                name: node.id.name,
                owner: enclosingFunctionOrProgram(node),
              });
            }
            return;
          }
          if (node.type === 'AssignmentExpression' && node.operator === '=') {
            if (node.left.type === 'Identifier' && isAwaitedTrackedFetch(node.right)) {
              assignments.push({
                node,
                name: node.left.name,
                owner: enclosingFunctionOrProgram(node),
              });
            }
            return;
          }
          if (node.type === 'ReturnStatement') {
            const owner = enclosingFunctionOrProgram(node);
            const ownerReturns = returnsByOwner.get(owner);
            if (ownerReturns === undefined) {
              returnsByOwner.set(owner, [node]);
            } else {
              ownerReturns.push(node);
            }
          }
        });

        const reported = new Set<ReturnStatement>();
        for (const assignment of assignments) {
          const { owner, name } = assignment;
          const ownerReturns = returnsByOwner.get(owner) ?? [];
          for (const returnNode of ownerReturns) {
            if (reported.has(returnNode)) continue;
            if (returnNode.start < assignment.node.end) continue;
            if (returnInsideFetchCatch(returnNode, assignment.node)) continue;
            if (!isReturnReachableFromAssignment(assignment.node, returnNode)) continue;
            if (returnForwardsResponse(returnNode, name)) continue;
            if (returnGuardedByNullishBody(returnNode, name, owner, assignment.node)) continue;
            if (disposalDominatesNode(returnNode, assignment.node, name, owner, visitorKeys)) {
              continue;
            }
            if (disposedInAncestorFinally(returnNode, owner, name, visitorKeys)) {
              continue;
            }
            reported.add(returnNode);
            context.report({ node: returnNode, messageId: 'requireDisposalBeforeReturn' });
          }
        }
      },
    };
  },
});
