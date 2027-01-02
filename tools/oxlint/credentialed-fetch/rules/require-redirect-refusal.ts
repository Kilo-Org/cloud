import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type VisitorKeys = Readonly<Record<string, readonly string[]>>;

const CREDENTIAL_HEADER =
  /(?:authorization|proxy-authorization|cookie|api[-_]?key|apikey|token|secret)/i;
const CREDENTIAL_IDENTIFIER = /(?:auth|token|api[-_]?key|apikey|secret|credential)/i;
const REDIRECT_REFUSAL_VALUES = new Set(['error', 'manual']);
const FETCH_CALLEE_NAMES = new Set(['fetch', 'fetchImpl', 'fetchFn', 'fetcher']);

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

function hasAnalyzableLocalDefinition(variable: Variable): boolean {
  return variable.defs.some(
    definition =>
      (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') ||
      (definition.type === 'FunctionName' && isNode(definition.node))
  );
}

function propertyKeyName(property: ESTree.Property): string | null {
  const key = property.key as ESTree.Node;
  if (property.computed) {
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    if (key.type === 'Identifier') return key.name;
    if (key.type === 'MemberExpression' && !key.computed && key.property.type === 'Identifier') {
      return key.property.name;
    }
    return null;
  }
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function isCredentialHeaderName(name: string): boolean {
  return CREDENTIAL_HEADER.test(name);
}

function isRefusalLiteral(value: ESTree.Expression | ESTree.Pattern | null): boolean {
  if (value === null) return false;
  const target = unwrap(value as ESTree.Expression);
  if (target.type === 'Literal') {
    return typeof target.value === 'string' && REDIRECT_REFUSAL_VALUES.has(target.value);
  }
  if (target.type === 'ConditionalExpression') {
    return isRefusalLiteral(target.consequent) && isRefusalLiteral(target.alternate);
  }
  if (target.type === 'LogicalExpression') {
    return isRefusalLiteral(target.left) && isRefusalLiteral(target.right);
  }
  return false;
}

function collectReturns(
  node: ESTree.Node,
  visitorKeys: VisitorKeys,
  returns: ESTree.Expression[]
): void {
  if (isFunctionNode(node)) return;
  if (node.type === 'ReturnStatement') {
    if (node.argument !== null) returns.push(node.argument);
    return;
  }
  const keys = visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item)) collectReturns(item, visitorKeys, returns);
      }
    } else if (isNode(child)) {
      collectReturns(child, visitorKeys, returns);
    }
  }
}

function functionReturnCredentialHeaders(
  sourceCode: SourceCode,
  node: ESTree.Node,
  seen: Set<object>
): boolean {
  if (seen.has(node)) return false;
  seen.add(node);
  if (!isFunctionNode(node)) return false;
  const fn = node as
    | ESTree.FunctionDeclaration
    | ESTree.FunctionExpression
    | ESTree.ArrowFunctionExpression;
  if (fn.body.type !== 'BlockStatement') {
    return expressionHasCredentialHeaders(sourceCode, fn.body, seen);
  }
  const returns: ESTree.Expression[] = [];
  collectReturns(fn.body, sourceCode.visitorKeys, returns);
  return returns.some(returned => expressionHasCredentialHeaders(sourceCode, returned, seen));
}

function variableCredentialHeaders(
  sourceCode: SourceCode,
  variable: Variable,
  seen: Set<object>
): boolean {
  for (const definition of variable.defs) {
    if (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
      const init = definition.node.init;
      if (init === null) continue;
      if (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') {
        if (functionReturnCredentialHeaders(sourceCode, init, seen)) return true;
      } else if (expressionHasCredentialHeaders(sourceCode, init, seen)) {
        return true;
      }
    }
    if (definition.type === 'FunctionName' && isNode(definition.node)) {
      if (functionReturnCredentialHeaders(sourceCode, definition.node, seen)) return true;
    }
  }
  return false;
}

function identifierHasCredentialHeaders(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference,
  seen: Set<object>
): boolean {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable !== null && hasAnalyzableLocalDefinition(variable)) {
    return variableCredentialHeaders(sourceCode, variable, seen);
  }
  return CREDENTIAL_IDENTIFIER.test(identifier.name);
}

function callHasCredentialHeaders(
  sourceCode: SourceCode,
  callee: ESTree.Expression,
  seen: Set<object>
): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') {
    return identifierHasCredentialHeaders(sourceCode, target, seen);
  }
  return false;
}

function objectHasCredentialHeaders(
  sourceCode: SourceCode,
  object: ESTree.ObjectExpression,
  seen: Set<object>
): boolean {
  for (const property of object.properties) {
    if (property.type === 'SpreadElement') {
      if (expressionHasCredentialHeaders(sourceCode, property.argument, seen)) return true;
      continue;
    }
    if (property.type !== 'Property') continue;
    const name = propertyKeyName(property);
    if (name !== null && isCredentialHeaderName(name)) return true;
  }
  return false;
}

function headersInitHasCredentialHeaders(
  sourceCode: SourceCode,
  argument: ESTree.Expression | ESTree.SpreadElement,
  seen: Set<object>
): boolean {
  if (argument.type === 'SpreadElement') {
    return expressionHasCredentialHeaders(sourceCode, argument.argument, seen);
  }
  const target = unwrap(argument);
  if (target.type !== 'ArrayExpression') {
    return expressionHasCredentialHeaders(sourceCode, target, seen);
  }
  for (const element of target.elements) {
    if (element === null) continue;
    if (element.type === 'SpreadElement') {
      if (expressionHasCredentialHeaders(sourceCode, element.argument, seen)) return true;
      continue;
    }
    const entry = unwrap(element);
    if (entry.type !== 'ArrayExpression') {
      if (expressionHasCredentialHeaders(sourceCode, entry, seen)) return true;
      continue;
    }
    const nameNode = entry.elements[0];
    if (nameNode === null || nameNode === undefined || nameNode.type === 'SpreadElement') {
      continue;
    }
    const name = unwrap(nameNode);
    if (name.type === 'Literal') {
      if (typeof name.value === 'string' && isCredentialHeaderName(name.value)) return true;
      continue;
    }
    if (expressionHasCredentialHeaders(sourceCode, name, seen)) return true;
  }
  return false;
}

function expressionHasCredentialHeaders(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<object>
): boolean {
  const target = unwrap(expression);
  if (seen.has(target)) return false;
  seen.add(target);
  switch (target.type) {
    case 'ObjectExpression':
      return objectHasCredentialHeaders(sourceCode, target, seen);
    case 'Identifier':
      return identifierHasCredentialHeaders(sourceCode, target, seen);
    case 'CallExpression':
      if (callHasCredentialHeaders(sourceCode, target.callee, seen)) return true;
      return target.arguments.some(argument =>
        argument.type === 'SpreadElement'
          ? expressionHasCredentialHeaders(sourceCode, argument.argument, seen)
          : expressionHasCredentialHeaders(sourceCode, argument, seen)
      );
    case 'NewExpression':
      if (target.callee.type === 'Identifier' && target.callee.name === 'Headers') {
        return target.arguments.some(argument =>
          headersInitHasCredentialHeaders(sourceCode, argument, seen)
        );
      }
      return callHasCredentialHeaders(sourceCode, target.callee, seen);
    case 'ConditionalExpression':
      return (
        expressionHasCredentialHeaders(sourceCode, target.consequent, seen) ||
        expressionHasCredentialHeaders(sourceCode, target.alternate, seen)
      );
    case 'LogicalExpression':
      return (
        expressionHasCredentialHeaders(sourceCode, target.left, seen) ||
        expressionHasCredentialHeaders(sourceCode, target.right, seen)
      );
    case 'AwaitExpression':
      return expressionHasCredentialHeaders(sourceCode, target.argument, seen);
    default:
      return false;
  }
}

function objectHasCredentials(sourceCode: SourceCode, object: ESTree.ObjectExpression): boolean {
  for (const property of object.properties) {
    if (property.type !== 'Property') continue;
    const name = propertyKeyName(property);
    if (
      name === 'headers' &&
      expressionHasCredentialHeaders(sourceCode, property.value as ESTree.Expression, new Set())
    ) {
      return true;
    }
    if (
      name === 'credentials' &&
      property.value.type === 'Literal' &&
      (property.value.value === 'include' || property.value.value === 'same-origin')
    ) {
      return true;
    }
  }
  return false;
}

function isAlwaysTruthy(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'ObjectExpression':
    case 'ArrayExpression':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
    case 'NewExpression':
      return true;
    case 'Literal':
      return Boolean(target.value);
    default:
      return false;
  }
}

/**
 * Returns whether spreading `expression` is guaranteed to leave `redirect`
 * refused, given whether the preceding properties already refuse it.
 */
function redirectRefusedAfterSpread(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<object>,
  refused: boolean
): boolean {
  const target = unwrap(expression);
  if (seen.has(target)) return false;
  switch (target.type) {
    case 'ObjectExpression': {
      seen.add(target);
      let current = refused;
      for (const property of target.properties) {
        if (property.type === 'SpreadElement') {
          current = redirectRefusedAfterSpread(sourceCode, property.argument, seen, current);
          continue;
        }
        if (property.type !== 'Property') continue;
        if (propertyKeyName(property) === 'redirect') {
          current = isRefusalLiteral(property.value);
        }
      }
      return current;
    }
    case 'ConditionalExpression':
      return (
        redirectRefusedAfterSpread(sourceCode, target.consequent, seen, refused) &&
        redirectRefusedAfterSpread(sourceCode, target.alternate, seen, refused)
      );
    case 'LogicalExpression': {
      if (target.operator === '&&') {
        // A falsy left operand spreads nothing and preserves the current refusal.
        if (isAlwaysTruthy(target.left)) {
          return redirectRefusedAfterSpread(sourceCode, target.right, seen, refused);
        }
        return refused && redirectRefusedAfterSpread(sourceCode, target.right, seen, refused);
      }
      if (target.operator === '||' && isAlwaysTruthy(target.left)) {
        return redirectRefusedAfterSpread(sourceCode, target.left, seen, refused);
      }
      // Either operand can be the spread value; both must leave redirect refused.
      return (
        redirectRefusedAfterSpread(sourceCode, target.left, seen, refused) &&
        redirectRefusedAfterSpread(sourceCode, target.right, seen, refused)
      );
    }
    default:
      // Unknown spread expressions may set or override redirect.
      return false;
  }
}

function objectRefusesRedirects(
  sourceCode: SourceCode,
  object: ESTree.ObjectExpression,
  seen: Set<object>
): boolean {
  return redirectRefusedAfterSpread(sourceCode, object, seen, false);
}

function enclosingFunctionOrProgram(node: ESTree.Node): ESTree.Node | null {
  let current = node.parent;
  while (current != null) {
    if (isFunctionNode(current) || current.type === 'Program') return current;
    current = current.parent;
  }
  return null;
}

function precedingStatements(call: ESTree.Node, owner: ESTree.Node): ESTree.Node[] {
  const statements: ESTree.Node[] = [];
  let current: ESTree.Node = call;
  while (current !== owner && current.parent != null) {
    const parent: ESTree.Node = current.parent;
    if (parent.type === 'BlockStatement' || parent.type === 'Program') {
      const index = parent.body.indexOf(current as ESTree.Statement);
      if (index > 0) statements.unshift(...parent.body.slice(0, index));
    }
    current = parent;
  }
  return statements;
}

function assignmentRedirectKind(
  sourceCode: SourceCode,
  node: ESTree.AssignmentExpression,
  variable: Variable
): 'refusal' | 'other' | null {
  const left = node.left;
  if (left.type !== 'MemberExpression') return null;
  if (left.computed || left.property.type !== 'Identifier' || left.property.name !== 'redirect') {
    return null;
  }
  const object = unwrap(left.object as ESTree.Expression);
  if (object.type !== 'Identifier' || object.name !== variable.name) return null;
  const resolved = resolveVariable(sourceCode, object);
  if (resolved !== null && resolved !== variable) return null;
  if (node.operator !== '=' || !isRefusalLiteral(node.right)) return 'other';
  return 'refusal';
}

function scanRedirectAssignments(
  node: ESTree.Node,
  sourceCode: SourceCode,
  variable: Variable
): 'none' | 'refusal' | 'other' {
  if (isFunctionNode(node)) return 'none';
  if (node.type === 'AssignmentExpression') {
    const kind = assignmentRedirectKind(sourceCode, node, variable);
    if (kind !== null) return kind;
  }
  let foundRefusal = false;
  const keys = sourceCode.visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (!isNode(item)) continue;
        const result = scanRedirectAssignments(item, sourceCode, variable);
        if (result === 'other') return 'other';
        if (result === 'refusal') foundRefusal = true;
      }
    } else if (isNode(child)) {
      const result = scanRedirectAssignments(child, sourceCode, variable);
      if (result === 'other') return 'other';
      if (result === 'refusal') foundRefusal = true;
    }
  }
  return foundRefusal ? 'refusal' : 'none';
}

function applyRedirectAssignments(
  sourceCode: SourceCode,
  variable: Variable,
  call: ESTree.Node,
  initialRefused: boolean
): boolean {
  const owner = enclosingFunctionOrProgram(call);
  if (owner === null) return initialRefused;
  let refused = initialRefused;
  for (const statement of precedingStatements(call, owner)) {
    let direct: 'refusal' | 'other' | null = null;
    if (
      statement.type === 'ExpressionStatement' &&
      statement.expression.type === 'AssignmentExpression'
    ) {
      direct = assignmentRedirectKind(sourceCode, statement.expression, variable);
    }
    if (direct === 'refusal') {
      refused = true;
      continue;
    }
    if (direct === 'other') {
      refused = false;
      continue;
    }
    if (scanRedirectAssignments(statement, sourceCode, variable) === 'other') {
      refused = false;
    }
  }
  return refused;
}

type OptionsStatus = 'none' | 'valid' | 'missing';

function analyzeOptions(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  call: ESTree.Node,
  seen: Set<object>
): OptionsStatus {
  const target = unwrap(expression);
  switch (target.type) {
    case 'ObjectExpression':
      if (!objectHasCredentials(sourceCode, target)) return 'none';
      return objectRefusesRedirects(sourceCode, target, new Set()) ? 'valid' : 'missing';
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable === null || !hasAnalyzableLocalDefinition(variable)) return 'none';
      if (seen.has(variable)) return 'none';
      seen.add(variable);
      const inits: ESTree.Expression[] = [];
      for (const definition of variable.defs) {
        if (
          definition.type === 'Variable' &&
          definition.node.type === 'VariableDeclarator' &&
          definition.node.init !== null
        ) {
          inits.push(definition.node.init);
        }
      }
      if (inits.length === 0) return 'none';
      let hasCredentials = false;
      let hasMissing = false;
      let hasValid = false;
      for (const init of inits) {
        const status = analyzeOptions(sourceCode, init, call, new Set(seen));
        if (status === 'valid') {
          hasCredentials = true;
          hasValid = true;
        } else if (status === 'missing') {
          hasCredentials = true;
          hasMissing = true;
        }
      }
      if (!hasCredentials) return 'none';
      let refused = hasValid && !hasMissing;
      refused = applyRedirectAssignments(sourceCode, variable, call, refused);
      return refused ? 'valid' : 'missing';
    }
    case 'ConditionalExpression': {
      const consequent = analyzeOptions(sourceCode, target.consequent, call, new Set(seen));
      const alternate = analyzeOptions(sourceCode, target.alternate, call, new Set(seen));
      if (consequent === 'missing' || alternate === 'missing') return 'missing';
      if (consequent === 'valid' || alternate === 'valid') return 'valid';
      return 'none';
    }
    case 'LogicalExpression': {
      const left = analyzeOptions(sourceCode, target.left, call, new Set(seen));
      const right = analyzeOptions(sourceCode, target.right, call, new Set(seen));
      if (left === 'missing' || right === 'missing') return 'missing';
      if (left === 'valid' || right === 'valid') return 'valid';
      return 'none';
    }
    default:
      return 'none';
  }
}

function isFetchCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') return FETCH_CALLEE_NAMES.has(target.name);
  if (
    target.type === 'MemberExpression' &&
    !target.computed &&
    target.property.type === 'Identifier' &&
    FETCH_CALLEE_NAMES.has(target.property.name)
  ) {
    return true;
  }
  if (
    target.type === 'LogicalExpression' &&
    (target.operator === '??' || target.operator === '||')
  ) {
    return isFetchCallee(target.left) || isFetchCallee(target.right);
  }
  if (target.type === 'ConditionalExpression') {
    return isFetchCallee(target.consequent) || isFetchCallee(target.alternate);
  }
  return false;
}

function isFetchWithTimeoutCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') return target.name === 'fetchWithTimeout';
  return (
    target.type === 'MemberExpression' &&
    !target.computed &&
    target.property.type === 'Identifier' &&
    target.property.name === 'fetchWithTimeout'
  );
}

function isRequestCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') return target.name === 'Request';
  return (
    target.type === 'MemberExpression' &&
    !target.computed &&
    target.property.type === 'Identifier' &&
    target.property.name === 'Request'
  );
}

function optionsArgumentMissing(
  sourceCode: SourceCode,
  node: ESTree.Node,
  options: ESTree.Expression | ESTree.SpreadElement | undefined
): boolean {
  if (options === undefined || options.type === 'SpreadElement') return false;
  return analyzeOptions(sourceCode, options, node, new Set()) === 'missing';
}

/** Require credentialed fetch calls to refuse redirects before sending credentials. */
export const requireRedirectRefusalRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require credentialed fetch, fetchWithTimeout, and Request calls to set an explicit redirect refusal so credentials are not replayed across a redirect.',
    },
    messages: {
      requireRedirectRefusal:
        "Add redirect: 'manual' (or redirect: 'error' in Node/browser-only code; Cloudflare Workers throw on 'error' without fetch_redirect_error) to this credentialed request so a redirect cannot replay credentials to another origin.",
    },
  },
  createOnce(context) {
    const reportIfMissing = (
      node: ESTree.Node,
      options: (ESTree.Expression | ESTree.SpreadElement)[]
    ) => {
      if (options.every(option => !optionsArgumentMissing(context.sourceCode, node, option))) {
        return;
      }
      context.report({ node, messageId: 'requireRedirectRefusal' });
    };
    return {
      CallExpression(node) {
        if (isFetchCallee(node.callee)) {
          const options = node.arguments[1];
          reportIfMissing(node, options ? [options] : []);
          return;
        }
        if (isFetchWithTimeoutCallee(node.callee)) {
          // Both `fetchWithTimeout(url, init, ...)` and
          // `fetchWithTimeout(fetchImpl, url, init, ...)` place the options
          // argument in one of these two positions.
          reportIfMissing(
            node,
            [node.arguments[1], node.arguments[2]].filter(
              (argument): argument is ESTree.Expression | ESTree.SpreadElement =>
                argument !== undefined
            )
          );
        }
      },
      NewExpression(node) {
        if (!isRequestCallee(node.callee)) return;
        const options = node.arguments[1];
        if (options === undefined) return;
        reportIfMissing(node, [options]);
      },
    };
  },
});
