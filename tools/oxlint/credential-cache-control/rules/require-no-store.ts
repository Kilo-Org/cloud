import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const CREDENTIAL_KEYS = new Set([
  'token',
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'apiKey',
  'api_key',
  'secret',
  'clientSecret',
  'client_secret',
  'ticket',
  'credentials',
  'password',
  'privateKey',
  'private_key',
  'sessionToken',
  'session_token',
  'idToken',
  'id_token',
  'authToken',
  'auth_token',
  'verificationToken',
  'verification_token',
]);

const NO_STORE_DIRECTIVE = 'no-store';

type HeaderState = 'absent' | 'no-store' | 'other' | 'unknown';

type ResponseVariableInfo = {
  readonly variable: Variable;
  readonly container: ESTree.BlockStatement | ESTree.Program;
  readonly statementIndex: number;
};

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

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

function propertyKeyName(sourceCode: SourceCode, property: ESTree.Property): string | null {
  const key = property.key as ESTree.Node;
  if (property.computed) {
    return staticStringValue(sourceCode, key as ESTree.Expression);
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

function resolveConstBinding(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): { variable: Variable; init: ESTree.Expression } | null {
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

function stableVariableInitializer(variable: Variable): ESTree.Expression | null {
  const declarator = variableDeclarator(variable);
  if (declarator === null || declarator.id.type !== 'Identifier' || declarator.init === null) {
    return null;
  }
  const declaration = declarator.parent;
  if (
    declaration.type !== 'VariableDeclaration' ||
    (declaration.kind !== 'const' && declaration.kind !== 'let' && declaration.kind !== 'var') ||
    !variable.references.every(reference => reference.init || !reference.isWrite())
  ) {
    return null;
  }
  return declarator.init;
}

function identifierMatchesVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference,
  variable: Variable,
  seen: Set<Variable> = new Set()
): boolean {
  const resolved = resolveVariable(sourceCode, identifier);
  if (resolved === null) return identifier.name === variable.name;
  if (resolved === variable) return true;
  if (seen.has(resolved)) return false;
  seen.add(resolved);
  const init = stableVariableInitializer(resolved);
  if (init === null) return false;
  const target = unwrap(init);
  if (target.type !== 'Identifier') return false;
  return identifierMatchesVariable(
    sourceCode,
    target as ESTree.IdentifierReference,
    variable,
    seen
  );
}

function staticStringValue(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable> = new Set()
): string | null {
  const target = unwrap(expression);
  if (target.type === 'Literal') {
    return typeof target.value === 'string' ? target.value : null;
  }
  if (
    target.type === 'TemplateLiteral' &&
    target.expressions.length === 0 &&
    target.quasis.length === 1
  ) {
    const cooked = target.quasis[0]?.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  if (target.type === 'Identifier') {
    const binding = resolveConstBinding(sourceCode, target as ESTree.IdentifierReference);
    if (binding === null || seen.has(binding.variable)) return null;
    seen.add(binding.variable);
    return staticStringValue(sourceCode, binding.init, seen);
  }
  return null;
}

function cacheControlHasNoStore(value: string): boolean {
  return value.split(',').some(part => part.trim().toLowerCase() === NO_STORE_DIRECTIVE);
}

function valueGuaranteesNoStore(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable> = new Set()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'ConditionalExpression') {
    return (
      valueGuaranteesNoStore(sourceCode, target.consequent, new Set(seen)) &&
      valueGuaranteesNoStore(sourceCode, target.alternate, new Set(seen))
    );
  }
  if (target.type === 'Identifier') {
    const binding = resolveConstBinding(sourceCode, target as ESTree.IdentifierReference);
    if (binding === null || seen.has(binding.variable)) return false;
    seen.add(binding.variable);
    return valueGuaranteesNoStore(sourceCode, binding.init, seen);
  }
  const value = staticStringValue(sourceCode, target, seen);
  return value !== null && cacheControlHasNoStore(value);
}

function isNamedGlobalConstructor(expression: ESTree.Expression, name: string): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') return target.name === name;
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== name) return false;
  const globalName = unwrap(target.object as ESTree.Expression);
  return (
    globalName.type === 'Identifier' &&
    (globalName.name === 'globalThis' || globalName.name === 'window' || globalName.name === 'self')
  );
}

function cacheControlStateFromTupleArray(
  sourceCode: SourceCode,
  array: ESTree.ArrayExpression,
  seen: Set<object>
): HeaderState {
  if (seen.has(array)) return 'unknown';
  seen.add(array);
  let state: HeaderState = 'absent';
  for (const element of array.elements) {
    if (element === null) continue;
    if (element.type === 'SpreadElement') {
      state = 'unknown';
      continue;
    }
    if (element.type !== 'ArrayExpression' || element.elements.length === 0) {
      state = 'unknown';
      continue;
    }
    const keyNode = element.elements[0];
    if (keyNode == null || keyNode.type === 'SpreadElement') {
      state = 'unknown';
      continue;
    }
    const name = staticStringValue(sourceCode, keyNode as ESTree.Expression);
    if (name === null) {
      state = 'unknown';
      continue;
    }
    if (name.trim().toLowerCase() !== 'cache-control') continue;
    const valueNode = element.elements[1];
    state =
      valueNode != null &&
      valueNode.type !== 'SpreadElement' &&
      valueGuaranteesNoStore(sourceCode, valueNode as ESTree.Expression)
        ? 'no-store'
        : 'other';
  }
  return state;
}

function cacheControlStateFromObject(
  sourceCode: SourceCode,
  object: ESTree.ObjectExpression,
  seen: Set<object>
): HeaderState {
  if (seen.has(object)) return 'unknown';
  seen.add(object);
  let state: HeaderState = 'absent';
  for (const property of object.properties) {
    if (property.type === 'SpreadElement') {
      const spreadState = cacheControlStateFromExpression(
        sourceCode,
        property.argument,
        new Set(seen)
      );
      if (spreadState !== 'absent') state = spreadState;
      continue;
    }
    if (property.type !== 'Property') continue;
    const name = propertyKeyName(sourceCode, property);
    if (name === null) {
      if (property.computed) state = 'unknown';
      continue;
    }
    if (name.toLowerCase() !== 'cache-control') continue;
    state = valueGuaranteesNoStore(sourceCode, property.value as ESTree.Expression)
      ? 'no-store'
      : 'other';
  }
  return state;
}

function cacheControlStateFromExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<object>
): HeaderState {
  const target = unwrap(expression);
  if (target.type === 'ObjectExpression') {
    return cacheControlStateFromObject(sourceCode, target, seen);
  }
  if (target.type === 'ArrayExpression') {
    return cacheControlStateFromTupleArray(sourceCode, target, seen);
  }
  if (target.type === 'NewExpression') {
    if (!isNamedGlobalConstructor(target.callee, 'Headers')) return 'unknown';
    const argument = target.arguments[0];
    if (argument === undefined) return 'absent';
    if (argument.type === 'SpreadElement') return 'unknown';
    return cacheControlStateFromExpression(sourceCode, argument as ESTree.Expression, seen);
  }
  if (target.type === 'Identifier') {
    const binding = resolveConstBinding(sourceCode, target as ESTree.IdentifierReference);
    if (binding === null || seen.has(binding.variable)) return 'unknown';
    seen.add(binding.variable);
    return cacheControlStateFromExpression(sourceCode, binding.init, seen);
  }
  if (target.type === 'ConditionalExpression') {
    const consequent = cacheControlStateFromExpression(
      sourceCode,
      target.consequent,
      new Set(seen)
    );
    const alternate = cacheControlStateFromExpression(sourceCode, target.alternate, new Set(seen));
    return consequent === alternate ? consequent : 'unknown';
  }
  return 'unknown';
}

function headersExpressionHasNoStore(
  sourceCode: SourceCode,
  expression: ESTree.Expression
): boolean {
  return cacheControlStateFromExpression(sourceCode, expression, new Set()) === 'no-store';
}

function initStateFromObject(
  sourceCode: SourceCode,
  object: ESTree.ObjectExpression,
  seen: Set<object>
): HeaderState {
  if (seen.has(object)) return 'unknown';
  seen.add(object);
  let state: HeaderState = 'absent';
  for (const property of object.properties) {
    if (property.type === 'SpreadElement') {
      const spreadState = initStateFromExpression(sourceCode, property.argument, new Set(seen));
      if (spreadState !== 'absent') state = spreadState;
      continue;
    }
    if (property.type !== 'Property') continue;
    const name = propertyKeyName(sourceCode, property);
    if (name === null) {
      if (property.computed) state = 'unknown';
      continue;
    }
    if (name !== 'headers') continue;
    state = headersExpressionHasNoStore(sourceCode, property.value as ESTree.Expression)
      ? 'no-store'
      : 'other';
  }
  return state;
}

function initStateFromExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<object>
): HeaderState {
  const target = unwrap(expression);
  if (target.type === 'ObjectExpression') {
    return initStateFromObject(sourceCode, target, seen);
  }
  if (target.type === 'Identifier') {
    const binding = resolveConstBinding(sourceCode, target as ESTree.IdentifierReference);
    if (binding === null || seen.has(binding.variable)) return 'unknown';
    seen.add(binding.variable);
    return initStateFromExpression(sourceCode, binding.init, seen);
  }
  if (target.type === 'ConditionalExpression') {
    const consequent = initStateFromExpression(sourceCode, target.consequent, new Set(seen));
    const alternate = initStateFromExpression(sourceCode, target.alternate, new Set(seen));
    return consequent === alternate ? consequent : 'unknown';
  }
  return 'unknown';
}

function initHasNoStore(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  return initStateFromExpression(sourceCode, expression, new Set()) === 'no-store';
}

function objectHasCredentialKey(
  sourceCode: SourceCode,
  object: ESTree.ObjectExpression,
  seen: Set<object>
): boolean {
  for (const property of object.properties) {
    if (property.type === 'SpreadElement') {
      if (payloadHasCredentialKey(sourceCode, property.argument, new Set(seen))) return true;
      continue;
    }
    if (property.type !== 'Property') continue;
    const name = propertyKeyName(sourceCode, property);
    if (name === null) {
      if (property.computed) return true;
    } else if (CREDENTIAL_KEYS.has(name)) {
      return true;
    }
    if (payloadHasCredentialKey(sourceCode, property.value as ESTree.Expression, new Set(seen))) {
      return true;
    }
  }
  return false;
}

function payloadHasCredentialKey(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<object>
): boolean {
  const target = unwrap(expression);
  if (seen.has(target)) return false;
  switch (target.type) {
    case 'ObjectExpression':
      seen.add(target);
      return objectHasCredentialKey(sourceCode, target, seen);
    case 'ArrayExpression':
      seen.add(target);
      return target.elements.some(element => {
        if (element === null) return false;
        if (element.type === 'SpreadElement') {
          return payloadHasCredentialKey(sourceCode, element.argument, new Set(seen));
        }
        return payloadHasCredentialKey(sourceCode, element as ESTree.Expression, new Set(seen));
      });
    case 'Identifier': {
      const binding = resolveConstBinding(sourceCode, target as ESTree.IdentifierReference);
      if (binding === null || seen.has(binding.variable)) return false;
      seen.add(binding.variable);
      return payloadHasCredentialKey(sourceCode, binding.init, seen);
    }
    case 'ConditionalExpression':
      return (
        payloadHasCredentialKey(sourceCode, target.consequent, new Set(seen)) ||
        payloadHasCredentialKey(sourceCode, target.alternate, new Set(seen))
      );
    case 'LogicalExpression':
      return (
        payloadHasCredentialKey(sourceCode, target.left, new Set(seen)) ||
        payloadHasCredentialKey(sourceCode, target.right, new Set(seen))
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && payloadHasCredentialKey(sourceCode, last, seen);
    }
    case 'AwaitExpression':
      return payloadHasCredentialKey(sourceCode, target.argument, seen);
    default:
      return false;
  }
}

function isJsonResponseCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'json') return false;
  const object = unwrap(target.object as ESTree.Expression);
  if (object.type === 'Identifier') {
    return object.name === 'NextResponse' || object.name === 'Response';
  }
  if (object.type !== 'MemberExpression') return false;
  const responseName = memberPropertyName(object);
  if (responseName !== 'NextResponse' && responseName !== 'Response') return false;
  const globalName = unwrap(object.object as ESTree.Expression);
  return (
    globalName.type === 'Identifier' &&
    (globalName.name === 'globalThis' || globalName.name === 'window' || globalName.name === 'self')
  );
}

function callIsReturnedDirectly(call: ESTree.CallExpression): boolean {
  let current = wrapTransparentAncestors(call);
  for (;;) {
    const parent = current.parent;
    if (parent == null) return false;
    const record = parent as unknown as Record<string, unknown>;
    switch (parent.type) {
      case 'ParenthesizedExpression':
      case 'ChainExpression':
      case 'TSAsExpression':
      case 'TSTypeAssertion':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
        if (record.expression !== current) return false;
        current = parent;
        continue;
      case 'ReturnStatement':
        return record.argument === current;
      case 'ArrowFunctionExpression':
        return record.body === current;
      case 'ConditionalExpression':
        if (record.consequent !== current && record.alternate !== current) return false;
        current = parent;
        continue;
      case 'LogicalExpression':
        if (record.left !== current && record.right !== current) return false;
        current = parent;
        continue;
      case 'SequenceExpression': {
        const expressions = record.expressions;
        if (!Array.isArray(expressions) || expressions[expressions.length - 1] !== current) {
          return false;
        }
        current = parent;
        continue;
      }
      default:
        return false;
    }
  }
}

function wrapTransparentAncestors(node: ESTree.Node): ESTree.Node {
  let current = node;
  for (;;) {
    const parent = current.parent;
    if (parent == null) return current;
    let inner: ESTree.Node | null = null;
    switch (parent.type) {
      case 'ParenthesizedExpression':
      case 'ChainExpression':
        inner = parent.expression;
        break;
      case 'TSAsExpression':
      case 'TSTypeAssertion':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
        inner = (parent as { expression: ESTree.Expression }).expression;
        break;
      default:
        return current;
    }
    if (inner !== current) return current;
    current = parent;
  }
}

function responseVariableForCall(
  sourceCode: SourceCode,
  call: ESTree.CallExpression
): ResponseVariableInfo | null {
  const wrapped = wrapTransparentAncestors(call);
  const declarator = wrapped.parent;
  if (declarator == null || declarator.type !== 'VariableDeclarator') return null;
  if (declarator.init === null || wrapTransparentAncestors(declarator.init) !== wrapped) {
    return null;
  }
  if (declarator.id.type !== 'Identifier') return null;
  const declaration = declarator.parent;
  if (
    declaration == null ||
    declaration.type !== 'VariableDeclaration' ||
    (declaration.kind !== 'const' && declaration.kind !== 'let' && declaration.kind !== 'var')
  ) {
    return null;
  }
  const container = declaration.parent;
  if (container == null) return null;
  if (container.type !== 'BlockStatement' && container.type !== 'Program') return null;
  const body = container.body as readonly ESTree.Node[];
  const statementIndex = body.indexOf(declaration);
  if (statementIndex < 0) return null;
  const variable = resolveVariable(
    sourceCode,
    declarator.id as unknown as ESTree.IdentifierReference
  );
  if (variable === null) return null;
  return { variable, container, statementIndex };
}

function cacheControlSetResult(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  variable: Variable
): boolean | null {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return null;
  const callee = unwrap(target.callee);
  if (callee.type !== 'MemberExpression') return null;
  const method = memberPropertyName(callee);
  if (method !== 'set' && method !== 'delete' && method !== 'append') return null;
  const headers = unwrap(callee.object as ESTree.Expression);
  if (headers.type !== 'MemberExpression') return null;
  if (memberPropertyName(headers) !== 'headers') return null;
  const responseObject = unwrap(headers.object as ESTree.Expression);
  if (responseObject.type !== 'Identifier') return null;
  if (
    !identifierMatchesVariable(
      sourceCode,
      responseObject as unknown as ESTree.IdentifierReference,
      variable
    )
  ) {
    return null;
  }
  const nameArgument = target.arguments[0];
  if (nameArgument === undefined || nameArgument.type === 'SpreadElement') return false;
  const headerName = staticStringValue(sourceCode, nameArgument);
  if (headerName === null) return false;
  if (headerName.trim().toLowerCase() !== 'cache-control') return null;
  if (method === 'delete') return false;
  const valueArgument = target.arguments[1];
  if (valueArgument === undefined || valueArgument.type === 'SpreadElement') return false;
  return valueGuaranteesNoStore(sourceCode, valueArgument);
}

function expressionReturnsVariable(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  variable: Variable,
  seen: Set<Variable> = new Set()
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      if (
        identifierMatchesVariable(
          sourceCode,
          target as unknown as ESTree.IdentifierReference,
          variable
        )
      ) {
        return true;
      }
      const resolved = resolveVariable(sourceCode, target as ESTree.IdentifierReference);
      if (resolved === null || seen.has(resolved)) return false;
      const init = stableVariableInitializer(resolved);
      if (init === null) return false;
      seen.add(resolved);
      return expressionReturnsVariable(sourceCode, init, variable, seen);
    }
    case 'ConditionalExpression':
      return (
        expressionReturnsVariable(sourceCode, target.consequent, variable, new Set(seen)) ||
        expressionReturnsVariable(sourceCode, target.alternate, variable, new Set(seen))
      );
    case 'LogicalExpression':
      return (
        expressionReturnsVariable(sourceCode, target.left, variable, new Set(seen)) ||
        expressionReturnsVariable(sourceCode, target.right, variable, new Set(seen))
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && expressionReturnsVariable(sourceCode, last, variable, seen);
    }
    default:
      return false;
  }
}

function statementReturnsVariable(
  sourceCode: SourceCode,
  statement: ESTree.Node,
  variable: Variable
): boolean {
  if (isFunctionNode(statement)) return false;
  if (statement.type === 'ReturnStatement') {
    if (statement.argument === null) return false;
    return expressionReturnsVariable(sourceCode, statement.argument, variable);
  }
  const keys = sourceCode.visitorKeys[statement.type] ?? [];
  const record = statement as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item) && statementReturnsVariable(sourceCode, item, variable)) return true;
      }
    } else if (isNode(child) && statementReturnsVariable(sourceCode, child, variable)) {
      return true;
    }
  }
  return false;
}

type MutationAnalysis = {
  other: boolean;
  unconditionalNoStore: boolean;
};

const CONDITIONAL_CHILD_NODES = new Set([
  'IfStatement',
  'SwitchStatement',
  'WhileStatement',
  'DoWhileStatement',
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'TryStatement',
  'ConditionalExpression',
  'LogicalExpression',
]);

function analyzeMutations(
  sourceCode: SourceCode,
  node: ESTree.Node,
  variable: Variable,
  conditional: boolean,
  analysis: MutationAnalysis
): void {
  if (isFunctionNode(node)) return;
  if (node.type === 'AssignmentExpression') {
    const left = unwrap(node.left as ESTree.Expression);
    if (
      left.type === 'Identifier' &&
      identifierMatchesVariable(sourceCode, left as unknown as ESTree.IdentifierReference, variable)
    ) {
      analysis.other = true;
      return;
    }
  }
  if (node.type === 'CallExpression' || node.type === 'ChainExpression') {
    const result = cacheControlSetResult(
      sourceCode,
      node as unknown as ESTree.Expression,
      variable
    );
    if (result !== null) {
      if (!result) analysis.other = true;
      else if (!conditional) analysis.unconditionalNoStore = true;
      return;
    }
  }
  const childConditional = conditional || CONDITIONAL_CHILD_NODES.has(node.type);
  const keys = sourceCode.visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item)) {
          analyzeMutations(sourceCode, item, variable, childConditional, analysis);
        }
      }
    } else if (isNode(child)) {
      analyzeMutations(sourceCode, child, variable, childConditional, analysis);
    }
  }
}

function responseVariableHasNoStore(
  sourceCode: SourceCode,
  info: ResponseVariableInfo,
  initialNoStore: boolean
): boolean {
  let noStore = initialNoStore;
  const body = info.container.body as readonly ESTree.Node[];
  for (let index = info.statementIndex + 1; index < body.length; index += 1) {
    const statement = body[index];
    if (statement === undefined) continue;

    const analysis: MutationAnalysis = { other: false, unconditionalNoStore: false };
    analyzeMutations(sourceCode, statement, info.variable, false, analysis);
    if (analysis.other) {
      noStore = false;
    } else if (analysis.unconditionalNoStore) {
      noStore = true;
    }

    if (statement.type === 'ReturnStatement') {
      if (!statementReturnsVariable(sourceCode, statement, info.variable)) return false;
      return noStore;
    }

    if (statement.type === 'ThrowStatement') return false;

    if (statementReturnsVariable(sourceCode, statement, info.variable) && !noStore) {
      return false;
    }
  }
  return noStore;
}

/**
 * Require NextResponse.json() and Response.json() calls that return a credential-bearing
 * object literal to set a Cache-Control header that includes the no-store directive.
 */
export const requireNoStoreRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require credential-bearing NextResponse.json() and Response.json() calls to set Cache-Control to no-store.',
    },
    messages: {
      requireNoStore:
        'Credential-bearing JSON responses must set Cache-Control to no-store so shared caches and browsers do not store tokens or secrets.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isJsonResponseCallee(node.callee)) return;
        const payloadArgument = node.arguments[0];
        if (payloadArgument === undefined || payloadArgument.type === 'SpreadElement') return;
        if (!payloadHasCredentialKey(context.sourceCode, payloadArgument, new Set())) return;

        const initArgument = node.arguments[1];
        const initNoStore =
          initArgument !== undefined &&
          initArgument.type !== 'SpreadElement' &&
          initHasNoStore(context.sourceCode, initArgument);

        const info = responseVariableForCall(context.sourceCode, node);
        if (info !== null && responseVariableHasNoStore(context.sourceCode, info, initNoStore)) {
          return;
        }
        if (info === null && initNoStore && callIsReturnedDirectly(node)) return;

        context.report({ node, messageId: 'requireNoStore' });
      },
    };
  },
});
