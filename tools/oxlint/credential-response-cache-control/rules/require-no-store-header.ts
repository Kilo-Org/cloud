import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const CREDENTIAL_KEYS = new Set([
  'token',
  'refreshToken',
  'accessToken',
  'idToken',
  'apiKey',
  'clientSecret',
  'sessionToken',
  'authorization',
  'ticket',
  'streamTicket',
  'widgetToken',
  'signed_url',
]);

const CREDENTIAL_HELPER_NAME =
  /^(?:sign|mint|issue|generate|create)[A-Za-z0-9_]*(?:Token|Ticket|Credential|Secret)/;

const CREDENTIAL_HELPER_NAMES = new Set([
  'signStreamTicket',
  'mintUtsEntryTicket',
  'generateApiToken',
  'mintFromRequestSession',
  'issueImpactAdvocateVerifiedAccessToken',
  'verifyAuthentication',
  'generateAccessCode',
  'generateSignedUploadUrl',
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
    // Resolve keys independently: variables already visited while traversing a
    // property value must not suppress a computed credential key.
    return isExpressionNode(key) ? staticStringValue(sourceCode, key, new Set()) : null;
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

function patternBindsIdentifier(pattern: ESTree.Node, name: string): boolean {
  if (pattern.type === 'Identifier') return pattern.name === name;
  if (pattern.type === 'AssignmentPattern') {
    return pattern.left.type === 'Identifier' && pattern.left.name === name;
  }
  return false;
}

function findObjectPropertyValue(
  sourceCode: SourceCode,
  object: ESTree.ObjectExpression,
  key: string
): ESTree.Expression | null {
  for (let index = object.properties.length - 1; index >= 0; index -= 1) {
    const property = object.properties[index];
    if (property === undefined) continue;
    if (property.type === 'SpreadElement') return null;
    const name = propertyKeyName(sourceCode, property);
    if (name === null) return null;
    if (name === key) return property.value as ESTree.Expression;
  }
  return null;
}

function destructuredPropertyKeyForVariable(
  sourceCode: SourceCode,
  variable: Variable
): string | null {
  for (const definition of variable.defs) {
    if (definition.type !== 'Variable' || definition.node.type !== 'VariableDeclarator') {
      continue;
    }
    const id = definition.node.id;
    if (id.type !== 'ObjectPattern') continue;
    const property = id.properties.find(
      candidate =>
        candidate.type === 'Property' &&
        patternBindsIdentifier(candidate.value as ESTree.Node, variable.name)
    );
    if (property === undefined || property.type !== 'Property') continue;
    const key = propertyKeyName(sourceCode, property);
    if (key !== null) return key;
  }
  return null;
}

function isCallOrAwaitCallExpression(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'CallExpression') return true;
  if (target.type !== 'AwaitExpression') return false;
  return unwrap(target.argument).type === 'CallExpression';
}

function resolvesToCallOrAwaitCallExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<object>
): boolean {
  const target = unwrap(expression);
  if (isCallOrAwaitCallExpression(target)) return true;
  if (target.type !== 'Identifier') return false;
  const variable = resolveVariable(sourceCode, target);
  if (variable === null || seen.has(variable)) return false;
  seen.add(variable);
  try {
    if (variable.references.some(reference => reference.isWrite() && !reference.init)) {
      return false;
    }
    return variable.defs.some(definition => {
      if (
        definition.type !== 'Variable' ||
        definition.node.type !== 'VariableDeclarator' ||
        definition.node.id.type !== 'Identifier'
      ) {
        return false;
      }
      const init = definition.node.init;
      return init !== null && resolvesToCallOrAwaitCallExpression(sourceCode, init, seen);
    });
  } finally {
    seen.delete(variable);
  }
}

function variableInitializers(sourceCode: SourceCode, variable: Variable): ESTree.Expression[] {
  if (variable.references.some(reference => reference.isWrite() && !reference.init)) {
    return [];
  }
  const initializers: ESTree.Expression[] = [];
  for (const definition of variable.defs) {
    if (
      definition.type !== 'Variable' ||
      definition.node.type !== 'VariableDeclarator' ||
      definition.node.init === null
    ) {
      continue;
    }
    const init = definition.node.init;
    const id = definition.node.id;
    if (id.type === 'Identifier') {
      initializers.push(init);
      continue;
    }
    if (id.type !== 'ObjectPattern') continue;
    const property = id.properties.find(
      candidate =>
        candidate.type === 'Property' &&
        patternBindsIdentifier(candidate.value as ESTree.Node, variable.name)
    );
    if (property === undefined || property.type !== 'Property') continue;
    const key = propertyKeyName(sourceCode, property);
    if (key === null) continue;
    if (init.type === 'ObjectExpression') {
      const value = findObjectPropertyValue(sourceCode, init, key);
      if (value !== null) initializers.push(value);
    } else if (resolvesToCallOrAwaitCallExpression(sourceCode, init, new Set())) {
      // A helper call initializer (directly or through an identifier) is kept
      // whole so helper-name recognition can see the producer of a destructured
      // property.
      initializers.push(init);
    }
  }
  return initializers;
}

function staticStringValue(
  sourceCode: SourceCode,
  expression: ESTree.Expression | ESTree.Pattern,
  seen: Set<object>
): string | null {
  if (!isExpressionNode(expression)) return null;
  const target = unwrap(expression);
  switch (target.type) {
    case 'Literal':
      return typeof target.value === 'string' ? target.value : null;
    case 'TemplateLiteral':
      if (target.expressions.length !== 0) return null;
      return target.quasis[0]?.value.cooked ?? target.quasis[0]?.value.raw ?? null;
    case 'BinaryExpression': {
      if (target.operator !== '+') return null;
      const left = staticStringValue(sourceCode, target.left, seen);
      const right = staticStringValue(sourceCode, target.right, seen);
      return left !== null && right !== null ? left + right : null;
    }
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable === null || seen.has(variable)) return null;
      seen.add(variable);
      try {
        const initializers = variableInitializers(sourceCode, variable);
        if (initializers.length === 0) return null;
        let value: string | null = null;
        for (const initializer of initializers) {
          const resolved = staticStringValue(sourceCode, initializer, seen);
          if (resolved === null) return null;
          if (value === null) value = resolved;
          else if (value !== resolved) return null;
        }
        return value;
      } finally {
        seen.delete(variable);
      }
    }
    default:
      return null;
  }
}

function isExpressionNode(node: unknown): node is ESTree.Expression {
  return isNode(node);
}

function hasNoStoreDirective(value: string): boolean {
  return value
    .split(',')
    .map(part => part.trim().toLowerCase())
    .some(directive => directive === 'no-store');
}

function pickCacheControl(headers: Map<string, string | null>): Map<string, string | null> {
  return headers.has('cache-control')
    ? new Map<string, string | null>([['cache-control', headers.get('cache-control') ?? null]])
    : new Map<string, string | null>();
}

/**
 * Merges two possible Cache-Control entries. Both branches carrying the
 * no-store directive satisfy the rule even when their extra directives differ.
 */
function mergeCacheControlEntries(
  left: Map<string, string | null>,
  right: Map<string, string | null>
): Map<string, string | null> {
  const leftHasKey = left.has('cache-control');
  const rightHasKey = right.has('cache-control');
  if (!leftHasKey && !rightHasKey) return new Map<string, string | null>();
  if (!leftHasKey || !rightHasKey) return new Map<string, string | null>([['cache-control', null]]);
  const leftValue = left.get('cache-control') ?? null;
  const rightValue = right.get('cache-control') ?? null;
  if (
    typeof leftValue === 'string' &&
    typeof rightValue === 'string' &&
    hasNoStoreDirective(leftValue) &&
    hasNoStoreDirective(rightValue)
  ) {
    return new Map<string, string | null>([['cache-control', 'no-store']]);
  }
  if (leftValue === rightValue) {
    return new Map<string, string | null>([['cache-control', leftValue]]);
  }
  return new Map<string, string | null>([['cache-control', null]]);
}

/**
 * Records that an unrecognized header key or spread may override
 * Cache-Control. Keeping the null entry (rather than clearing the map) lets an
 * outer object spread observe that the override may have happened.
 */
function markUnknownCacheControl(headers: Map<string, string | null>): void {
  headers.clear();
  headers.set('cache-control', null);
}

/**
 * Returns a map of lowercased header names to static string values (or null
 * when the value cannot be resolved statically). An unrecognized spread clears
 * prior entries because it may override any header; later properties still
 * establish their own values. Returns null only when the expression itself
 * cannot be analyzed as a header container.
 */
function analyzeHeaderEntries(
  sourceCode: SourceCode,
  expression: ESTree.Expression | ESTree.Pattern,
  seen: Set<object>
): Map<string, string | null> | null {
  if (!isExpressionNode(expression)) return null;
  const target = unwrap(expression);
  switch (target.type) {
    case 'ObjectExpression': {
      const headers = new Map<string, string | null>();
      for (const property of target.properties) {
        if (property.type === 'SpreadElement') {
          const spread = analyzeHeaderEntries(sourceCode, property.argument, seen);
          if (spread === null) {
            markUnknownCacheControl(headers);
          } else {
            for (const [name, value] of spread) headers.set(name, value);
          }
          continue;
        }
        const name = propertyKeyName(sourceCode, property);
        if (name === null) {
          markUnknownCacheControl(headers);
          continue;
        }
        headers.set(
          name.toLowerCase(),
          staticStringValue(sourceCode, property.value as ESTree.Expression, seen)
        );
      }
      return headers;
    }
    case 'NewExpression': {
      const callee = unwrap(target.callee);
      if (callee.type !== 'Identifier' || callee.name !== 'Headers') return null;
      if (target.arguments.length === 0) return new Map<string, string | null>();
      if (target.arguments.length !== 1) return null;
      const argument = target.arguments[0] as ESTree.Expression | ESTree.SpreadElement;
      if (argument.type === 'SpreadElement') return null;
      return analyzeHeaderEntries(sourceCode, argument, seen);
    }
    case 'ArrayExpression': {
      const headers = new Map<string, string | null>();
      for (const element of target.elements) {
        if (element === null) continue;
        if (element.type === 'SpreadElement') {
          const spread = analyzeHeaderEntries(sourceCode, element.argument, seen);
          if (spread === null) {
            markUnknownCacheControl(headers);
          } else {
            for (const [name, value] of spread) headers.set(name, value);
          }
          continue;
        }
        const entry = unwrap(element);
        if (entry.type !== 'ArrayExpression' || entry.elements.length < 2) {
          markUnknownCacheControl(headers);
          continue;
        }
        const nameNode = entry.elements[0];
        const valueNode = entry.elements[1];
        if (
          nameNode === null ||
          nameNode === undefined ||
          nameNode.type === 'SpreadElement' ||
          valueNode === null ||
          valueNode === undefined ||
          valueNode.type === 'SpreadElement'
        ) {
          markUnknownCacheControl(headers);
          continue;
        }
        const name = staticStringValue(sourceCode, nameNode, seen);
        if (name === null) {
          markUnknownCacheControl(headers);
          continue;
        }
        headers.set(name.toLowerCase(), staticStringValue(sourceCode, valueNode, seen));
      }
      return headers;
    }
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable === null || seen.has(variable)) return null;
      seen.add(variable);
      try {
        const initializers = variableInitializers(sourceCode, variable);
        if (initializers.length === 0) return null;
        if (initializers.length === 1) {
          return analyzeHeaderEntries(sourceCode, initializers[0], seen);
        }
        let merged: Map<string, string | null> | null = null;
        for (const initializer of initializers) {
          const headers = analyzeHeaderEntries(sourceCode, initializer, seen);
          if (headers === null) return null;
          const current = pickCacheControl(headers);
          merged = merged === null ? current : mergeCacheControlEntries(merged, current);
        }
        return merged ?? new Map<string, string | null>();
      } finally {
        seen.delete(variable);
      }
    }
    case 'ConditionalExpression':
    case 'LogicalExpression': {
      const left =
        target.type === 'ConditionalExpression'
          ? analyzeHeaderEntries(sourceCode, target.consequent, seen)
          : analyzeHeaderEntries(sourceCode, target.left, seen);
      const right =
        target.type === 'ConditionalExpression'
          ? analyzeHeaderEntries(sourceCode, target.alternate, seen)
          : analyzeHeaderEntries(sourceCode, target.right, seen);
      if (left === null || right === null) return null;
      return mergeCacheControlEntries(left, right);
    }
    default:
      return null;
  }
}

function headersHasNoStore(
  sourceCode: SourceCode,
  expression: ESTree.Expression | ESTree.Pattern,
  seen: Set<object>
): boolean {
  const headers = analyzeHeaderEntries(sourceCode, expression, seen);
  if (headers === null) return false;
  const value = headers.get('cache-control');
  return typeof value === 'string' && hasNoStoreDirective(value);
}

type OptionsHeadersState = 'absent' | 'no-store' | 'non-no-store' | 'no-store-or-absent';
type OptionsHeaders = Map<'headers', OptionsHeadersState>;

function combineOptionsHeadersStates(
  left: OptionsHeadersState,
  right: OptionsHeadersState
): OptionsHeadersState {
  if (left === right) return left;
  if (left === 'non-no-store' || right === 'non-no-store') return 'non-no-store';
  return 'no-store-or-absent';
}

function spreadOptionsHeaders(options: OptionsHeaders, spread: OptionsHeaders): void {
  const state = spread.get('headers') ?? 'absent';
  if (state === 'absent') return;
  if (state === 'no-store') {
    options.set('headers', 'no-store');
    return;
  }
  if (state === 'non-no-store') {
    options.set('headers', 'non-no-store');
    return;
  }
  const outer = options.get('headers') ?? 'absent';
  if (outer === 'no-store') {
    options.set('headers', 'no-store');
  } else if (outer === 'non-no-store') {
    options.set('headers', 'non-no-store');
  } else {
    options.set('headers', 'no-store-or-absent');
  }
}

/**
 * Returns the `headers` state for a ResponseInit-like object. Absence of a
 * `headers` property is distinct from a present non-no-store `headers` value:
 * spreading an object that never sets `headers` leaves an outer header intact,
 * while a present value may override it. An unrecognized spread or key records
 * a possible non-no-store override so nested spreads cannot hide it.
 */
function analyzeOptionsHeaders(
  sourceCode: SourceCode,
  expression: ESTree.Expression | ESTree.Pattern,
  seen: Set<object>
): OptionsHeaders | null {
  if (!isExpressionNode(expression)) return null;
  const target = unwrap(expression);
  switch (target.type) {
    case 'ObjectExpression': {
      const options: OptionsHeaders = new Map([['headers', 'absent']]);
      for (const property of target.properties) {
        if (property.type === 'SpreadElement') {
          const spread = analyzeOptionsHeaders(sourceCode, property.argument, seen);
          if (spread === null) {
            options.set('headers', 'non-no-store');
          } else {
            spreadOptionsHeaders(options, spread);
          }
          continue;
        }
        const name = propertyKeyName(sourceCode, property);
        if (name === null) {
          options.set('headers', 'non-no-store');
          continue;
        }
        if (name === 'headers') {
          options.set(
            'headers',
            headersHasNoStore(sourceCode, property.value as ESTree.Expression, new Set())
              ? 'no-store'
              : 'non-no-store'
          );
        }
      }
      return options;
    }
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable === null || seen.has(variable)) return null;
      seen.add(variable);
      try {
        const initializers = variableInitializers(sourceCode, variable);
        if (initializers.length === 0) return null;
        if (initializers.length === 1) {
          return analyzeOptionsHeaders(sourceCode, initializers[0], seen);
        }
        let state: OptionsHeadersState | null = null;
        for (const initializer of initializers) {
          const options = analyzeOptionsHeaders(sourceCode, initializer, seen);
          if (options === null) return null;
          const current = options.get('headers') ?? 'absent';
          state = state === null ? current : combineOptionsHeadersStates(state, current);
        }
        return new Map([['headers', state ?? 'absent']]);
      } finally {
        seen.delete(variable);
      }
    }
    case 'ConditionalExpression':
    case 'LogicalExpression': {
      const left =
        target.type === 'ConditionalExpression'
          ? analyzeOptionsHeaders(sourceCode, target.consequent, seen)
          : analyzeOptionsHeaders(sourceCode, target.left, seen);
      const right =
        target.type === 'ConditionalExpression'
          ? analyzeOptionsHeaders(sourceCode, target.alternate, seen)
          : analyzeOptionsHeaders(sourceCode, target.right, seen);
      if (left === null || right === null) return null;
      const state = combineOptionsHeadersStates(
        left.get('headers') ?? 'absent',
        right.get('headers') ?? 'absent'
      );
      return new Map([['headers', state]]);
    }
    default:
      return null;
  }
}

function optionsHasNoStore(
  sourceCode: SourceCode,
  expression: ESTree.Expression | ESTree.Pattern
): boolean {
  const options = analyzeOptionsHeaders(sourceCode, expression, new Set());
  return options?.get('headers') === 'no-store';
}

function isCredentialHelperName(name: string): boolean {
  return CREDENTIAL_HELPER_NAMES.has(name) || CREDENTIAL_HELPER_NAME.test(name);
}

function calleeName(callee: ESTree.Expression): string | null {
  const target = unwrap(callee);
  if (target.type === 'Identifier') return target.name;
  if (target.type === 'MemberExpression') return memberPropertyName(target);
  return null;
}

function expressionHasCredentialPayload(
  sourceCode: SourceCode,
  expression: ESTree.Expression | ESTree.Pattern,
  seen: Set<object>
): boolean {
  if (!isExpressionNode(expression)) return false;
  const target = unwrap(expression);
  if (seen.has(target)) return false;
  seen.add(target);
  switch (target.type) {
    case 'ObjectExpression':
      for (const property of target.properties) {
        if (property.type === 'SpreadElement') {
          if (expressionHasCredentialPayload(sourceCode, property.argument, seen)) return true;
          continue;
        }
        const name = propertyKeyName(sourceCode, property);
        if (name !== null && CREDENTIAL_KEYS.has(name)) return true;
        if (expressionHasCredentialPayload(sourceCode, property.value as ESTree.Expression, seen)) {
          return true;
        }
      }
      return false;
    case 'ArrayExpression':
      for (const element of target.elements) {
        if (element === null) continue;
        if (element.type === 'SpreadElement') {
          if (expressionHasCredentialPayload(sourceCode, element.argument, seen)) return true;
          continue;
        }
        if (expressionHasCredentialPayload(sourceCode, element, seen)) return true;
      }
      return false;
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable !== null && !seen.has(variable)) {
        seen.add(variable);
        const destructuredKey = destructuredPropertyKeyForVariable(sourceCode, variable);
        if (destructuredKey !== null && CREDENTIAL_KEYS.has(destructuredKey)) return true;
        const initializers = variableInitializers(sourceCode, variable);
        if (
          initializers.length > 0 &&
          initializers.some(initializer =>
            expressionHasCredentialPayload(sourceCode, initializer, seen)
          )
        ) {
          return true;
        }
      }
      return CREDENTIAL_KEYS.has(target.name);
    }
    case 'AwaitExpression':
      return expressionHasCredentialPayload(sourceCode, target.argument, seen);
    case 'ChainExpression':
      return expressionHasCredentialPayload(sourceCode, target.expression, seen);
    case 'CallExpression': {
      const name = calleeName(target.callee);
      return name !== null && isCredentialHelperName(name);
    }
    case 'NewExpression': {
      const name = calleeName(target.callee);
      return name !== null && isCredentialHelperName(name);
    }
    case 'MemberExpression': {
      const name = memberPropertyName(target);
      if (name !== null && CREDENTIAL_KEYS.has(name)) return true;
      return expressionHasCredentialPayload(sourceCode, target.object, seen);
    }
    case 'ConditionalExpression':
      return (
        expressionHasCredentialPayload(sourceCode, target.consequent, seen) ||
        expressionHasCredentialPayload(sourceCode, target.alternate, seen)
      );
    case 'LogicalExpression':
      return (
        expressionHasCredentialPayload(sourceCode, target.left, seen) ||
        expressionHasCredentialPayload(sourceCode, target.right, seen)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && expressionHasCredentialPayload(sourceCode, last, seen);
    }
    default:
      return false;
  }
}

function isJsonResponseCall(node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== 'json') return false;
  const object = unwrap(callee.object);
  return (
    object.type === 'Identifier' && (object.name === 'NextResponse' || object.name === 'Response')
  );
}

/** Require credential-returning JSON responses to send Cache-Control: no-store. */
export const requireNoStoreHeaderRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require JSON responses that return credentials to set Cache-Control: no-store so intermediaries and browsers cannot cache them.',
    },
    messages: {
      requireNoStoreHeader:
        "Set headers: { 'Cache-Control': 'no-store' } on this credential-returning JSON response so intermediaries and browsers cannot cache the credential.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isJsonResponseCall(node)) return;
        const body = node.arguments[0];
        if (body === undefined || body.type === 'SpreadElement') return;
        if (!expressionHasCredentialPayload(context.sourceCode, body, new Set())) return;
        const init = node.arguments[1];
        if (
          init !== undefined &&
          init.type !== 'SpreadElement' &&
          optionsHasNoStore(context.sourceCode, init)
        ) {
          return;
        }
        context.report({ node, messageId: 'requireNoStoreHeader' });
      },
    };
  },
});
