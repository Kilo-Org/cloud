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
]);

const CREDENTIAL_HELPER_NAME =
  /^(?:sign|mint|issue|generate|create)[A-Za-z0-9_]*(?:Token|Ticket|Credential|Secret)/;

const CREDENTIAL_HELPER_NAMES = new Set([
  'signStreamTicket',
  'mintUtsEntryTicket',
  'generateApiToken',
  'mintFromRequestSession',
  'issueImpactAdvocateVerifiedAccessToken',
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

function propertyKeyName(
  sourceCode: SourceCode,
  property: ESTree.Property,
  seen: Set<object>
): string | null {
  const key = property.key as ESTree.Node;
  if (property.computed) {
    return isExpressionNode(key) ? staticStringValue(sourceCode, key, seen) : null;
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

function variableInitializers(variable: Variable): ESTree.Expression[] {
  if (variable.references.some(reference => reference.isWrite() && !reference.init)) {
    return [];
  }
  const initializers: ESTree.Expression[] = [];
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      initializers.push(definition.node.init);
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
        const initializers = variableInitializers(variable);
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
            headers.clear();
          } else {
            for (const [name, value] of spread) headers.set(name, value);
          }
          continue;
        }
        const name = propertyKeyName(sourceCode, property, seen);
        if (name === null) {
          headers.clear();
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
            headers.clear();
          } else {
            for (const [name, value] of spread) headers.set(name, value);
          }
          continue;
        }
        const entry = unwrap(element);
        if (entry.type !== 'ArrayExpression' || entry.elements.length < 2) {
          headers.clear();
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
          headers.clear();
          continue;
        }
        const name = staticStringValue(sourceCode, nameNode, seen);
        if (name === null) {
          headers.clear();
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
        const initializers = variableInitializers(variable);
        if (initializers.length === 0) return null;
        if (initializers.length === 1) {
          return analyzeHeaderEntries(sourceCode, initializers[0], seen);
        }
        let hasKey: boolean | null = null;
        let value: string | null = null;
        for (const initializer of initializers) {
          const headers = analyzeHeaderEntries(sourceCode, initializer, seen);
          if (headers === null) return null;
          const currentHasKey = headers.has('cache-control');
          const currentValue = currentHasKey ? (headers.get('cache-control') ?? null) : null;
          if (hasKey === null) {
            hasKey = currentHasKey;
            value = currentValue;
          } else if (hasKey !== currentHasKey || value !== currentValue) {
            return new Map<string, string | null>([['cache-control', null]]);
          }
        }
        if (hasKey === true) return new Map<string, string | null>([['cache-control', value]]);
        return new Map<string, string | null>();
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
      const leftHasKey = left.has('cache-control');
      const rightHasKey = right.has('cache-control');
      const leftValue = leftHasKey ? (left.get('cache-control') ?? null) : null;
      const rightValue = rightHasKey ? (right.get('cache-control') ?? null) : null;
      if (leftHasKey === rightHasKey && leftValue === rightValue) {
        return leftHasKey
          ? new Map<string, string | null>([['cache-control', leftValue]])
          : new Map<string, string | null>();
      }
      return new Map<string, string | null>([['cache-control', null]]);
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

/**
 * Returns a map containing only the `headers` key for a ResponseInit-like
 * object: true when headers guarantee no-store, false when they do not or are
 * unknown. An unrecognized spread clears prior state because it may override
 * headers; later properties still establish their own values.
 */
function analyzeOptionsHeaders(
  sourceCode: SourceCode,
  expression: ESTree.Expression | ESTree.Pattern,
  seen: Set<object>
): Map<'headers', boolean> | null {
  if (!isExpressionNode(expression)) return null;
  const target = unwrap(expression);
  switch (target.type) {
    case 'ObjectExpression': {
      const options = new Map<'headers', boolean>();
      for (const property of target.properties) {
        if (property.type === 'SpreadElement') {
          const spread = analyzeOptionsHeaders(sourceCode, property.argument, seen);
          if (spread === null) {
            options.clear();
          } else {
            for (const [name, value] of spread) options.set(name, value);
          }
          continue;
        }
        const name = propertyKeyName(sourceCode, property, seen);
        if (name === null) {
          options.clear();
          continue;
        }
        if (name === 'headers') {
          options.set(
            'headers',
            headersHasNoStore(sourceCode, property.value as ESTree.Expression, new Set())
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
        const initializers = variableInitializers(variable);
        if (initializers.length === 0) return null;
        if (initializers.length === 1) {
          return analyzeOptionsHeaders(sourceCode, initializers[0], seen);
        }
        let value: boolean | null = null;
        for (const initializer of initializers) {
          const options = analyzeOptionsHeaders(sourceCode, initializer, seen);
          if (options === null) return null;
          const current = options.get('headers');
          if (value === null) value = current ?? false;
          else if (value !== (current ?? false)) {
            return new Map<'headers', boolean>([['headers', false]]);
          }
        }
        return new Map<'headers', boolean>([['headers', value ?? false]]);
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
      const leftValue = left.get('headers') ?? false;
      const rightValue = right.get('headers') ?? false;
      if (leftValue === rightValue) {
        return new Map<'headers', boolean>([['headers', leftValue]]);
      }
      return new Map<'headers', boolean>([['headers', false]]);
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
  return options?.get('headers') === true;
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
        const name = propertyKeyName(sourceCode, property, seen);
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
        const initializers = variableInitializers(variable);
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
