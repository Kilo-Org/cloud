import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const CREDENTIAL_KEYS = new Set([
  'token',
  'apiToken',
  'api_token',
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'idToken',
  'id_token',
  'sessionToken',
  'session_token',
  'clientSecret',
  'client_secret',
  'apiKey',
  'api_key',
  'privateKey',
  'private_key',
  'authorization',
  'ticket',
  'emailHash',
  'secret',
  'credential',
  'credentials',
  'signed_url',
  'signedUrl',
  'code',
  'user_code',
  'device_code',
]);

const CREDENTIAL_ISSUANCE_CALLEE =
  /^(?:sign|issue|mint|create|generate)(?:[A-Z]\w*)?(?:Token|Ticket|Credential|Secret|ApiKey|AccessCode|DeviceCode|UserCode|AuthCode|SignInCode|OneTimeCode|VerificationCode|RecoveryCode|Url)s?$/;

// `code` commonly names a non-secret error/diagnostic field on arbitrary objects.
const AMBIGUOUS_MEMBER_KEYS = new Set(['code']);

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
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.id.type === 'Identifier'
  );
}

function variableInitializers(variable: Variable): ESTree.Expression[] {
  const initializers: ESTree.Expression[] = [];
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.id.type === 'Identifier' &&
      definition.node.init !== null
    ) {
      initializers.push(definition.node.init);
    }
  }
  return initializers;
}

function propertyKeyName(
  sourceCode: SourceCode,
  property: ESTree.Property,
  seen: Set<object>
): string | null {
  const key = property.key as ESTree.Node;
  if (property.computed) {
    return stringLiteralValue(sourceCode, key as ESTree.Expression, new Set(seen));
  }
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (member.computed) {
    const property = unwrap(member.property as ESTree.Expression);
    if (property.type === 'Literal' && typeof property.value === 'string') {
      return property.value;
    }
    if (property.type === 'Identifier') return property.name;
    return null;
  }
  if (member.property.type === 'Identifier') return member.property.name;
  return null;
}

function isCredentialIssuanceCall(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee);
  if (callee.type === 'Identifier') {
    return CREDENTIAL_ISSUANCE_CALLEE.test(callee.name);
  }
  if (callee.type === 'MemberExpression') {
    const name = memberPropertyName(callee);
    return name !== null && CREDENTIAL_ISSUANCE_CALLEE.test(name);
  }
  return false;
}

function objectHasCredentialKey(
  sourceCode: SourceCode,
  object: ESTree.ObjectExpression,
  seen: Set<object>,
  allowIssuanceCall: boolean,
  allowIdentifierName: boolean
): boolean {
  for (const property of object.properties) {
    if (property.type === 'SpreadElement') {
      if (
        expressionHasCredentialPayload(
          sourceCode,
          property.argument,
          new Set(seen),
          allowIssuanceCall,
          allowIdentifierName
        )
      ) {
        return true;
      }
      continue;
    }
    if (property.type !== 'Property') continue;
    const key = propertyKeyName(sourceCode, property, seen);
    if (key !== null && CREDENTIAL_KEYS.has(key)) return true;
    if (
      expressionHasCredentialPayload(
        sourceCode,
        property.value as ESTree.Expression,
        new Set(seen),
        allowIssuanceCall,
        allowIdentifierName
      )
    ) {
      return true;
    }
  }
  return false;
}

function expressionHasCredentialPayload(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<object>,
  allowIssuanceCall: boolean,
  allowIdentifierName: boolean
): boolean {
  const target = unwrap(expression);
  if (seen.has(target)) return false;
  seen.add(target);
  switch (target.type) {
    case 'ObjectExpression':
      return objectHasCredentialKey(
        sourceCode,
        target,
        seen,
        allowIssuanceCall,
        allowIdentifierName
      );
    case 'ArrayExpression':
      return target.elements.some(element => {
        if (element === null) return false;
        if (element.type === 'SpreadElement') {
          return expressionHasCredentialPayload(
            sourceCode,
            element.argument,
            new Set(seen),
            allowIssuanceCall,
            allowIdentifierName
          );
        }
        return expressionHasCredentialPayload(
          sourceCode,
          element,
          new Set(seen),
          allowIssuanceCall,
          allowIdentifierName
        );
      });
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable !== null && hasAnalyzableLocalDefinition(variable)) {
        if (
          variableInitializers(variable).some(initializer =>
            expressionHasCredentialPayload(
              sourceCode,
              initializer,
              new Set(seen),
              allowIssuanceCall,
              allowIdentifierName
            )
          )
        ) {
          return true;
        }
      }
      return allowIdentifierName && CREDENTIAL_KEYS.has(target.name);
    }
    case 'MemberExpression': {
      const propertyName = memberPropertyName(target);
      if (
        propertyName !== null &&
        CREDENTIAL_KEYS.has(propertyName) &&
        !AMBIGUOUS_MEMBER_KEYS.has(propertyName)
      ) {
        return true;
      }
      return expressionHasCredentialPayload(
        sourceCode,
        target.object as ESTree.Expression,
        new Set(seen),
        allowIssuanceCall,
        false
      );
    }
    case 'ConditionalExpression':
      return (
        expressionHasCredentialPayload(
          sourceCode,
          target.consequent,
          new Set(seen),
          allowIssuanceCall,
          allowIdentifierName
        ) ||
        expressionHasCredentialPayload(
          sourceCode,
          target.alternate,
          new Set(seen),
          allowIssuanceCall,
          allowIdentifierName
        )
      );
    case 'LogicalExpression':
      return (
        expressionHasCredentialPayload(
          sourceCode,
          target.left,
          new Set(seen),
          allowIssuanceCall,
          allowIdentifierName
        ) ||
        expressionHasCredentialPayload(
          sourceCode,
          target.right,
          new Set(seen),
          allowIssuanceCall,
          allowIdentifierName
        )
      );
    case 'AwaitExpression':
      return expressionHasCredentialPayload(
        sourceCode,
        target.argument,
        new Set(seen),
        allowIssuanceCall,
        allowIdentifierName
      );
    case 'CallExpression':
      return allowIssuanceCall && isCredentialIssuanceCall(target);
    default:
      return false;
  }
}

function stringLiteralValue(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<object>
): string | null {
  const target = unwrap(expression);
  if (target.type === 'Literal' && typeof target.value === 'string') return target.value;
  if (target.type === 'TemplateLiteral' && target.expressions.length === 0) {
    return target.quasis[0]?.value.cooked ?? null;
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target);
    if (variable === null || !hasAnalyzableLocalDefinition(variable) || seen.has(variable)) {
      return null;
    }
    seen.add(variable);
    const initializers = variableInitializers(variable);
    const values = initializers
      .map(initializer => stringLiteralValue(sourceCode, initializer, new Set(seen)))
      .filter((value): value is string => value !== null);
    if (values.length === initializers.length && values.length > 0) {
      return values[0] ?? null;
    }
  }
  return null;
}

function headerValueProvidesNoStore(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<object>
): boolean {
  const target = unwrap(expression);
  if (seen.has(target)) return false;
  seen.add(target);
  switch (target.type) {
    case 'Literal':
      if (typeof target.value !== 'string') return false;
      return target.value
        .split(',')
        .map(directive => directive.trim().toLowerCase())
        .includes('no-store');
    case 'TemplateLiteral': {
      if (target.expressions.length !== 0) return false;
      const value = target.quasis[0]?.value.cooked ?? '';
      return value
        .split(',')
        .map(directive => directive.trim().toLowerCase())
        .includes('no-store');
    }
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable === null || !hasAnalyzableLocalDefinition(variable)) return false;
      const initializers = variableInitializers(variable);
      if (initializers.length === 0) return false;
      return initializers.every(initializer =>
        headerValueProvidesNoStore(sourceCode, initializer, new Set(seen))
      );
    }
    case 'ConditionalExpression':
      return (
        headerValueProvidesNoStore(sourceCode, target.consequent, seen) &&
        headerValueProvidesNoStore(sourceCode, target.alternate, seen)
      );
    case 'LogicalExpression':
      return (
        headerValueProvidesNoStore(sourceCode, target.left, seen) &&
        headerValueProvidesNoStore(sourceCode, target.right, seen)
      );
    default:
      return false;
  }
}

function isCacheControlName(name: string): boolean {
  return name.trim().toLowerCase() === 'cache-control';
}

/**
 * Returns whether `expression` leaves the Cache-Control header providing
 * no-store, given whether preceding properties already provide it. Unknown
 * spreads may override the header, so they clear a previous guarantee.
 */
function headersInitHasNoStore(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<object>,
  initial: boolean
): boolean {
  const target = unwrap(expression);
  if (seen.has(target)) return false;
  seen.add(target);
  switch (target.type) {
    case 'ObjectExpression': {
      let current = initial;
      for (const property of target.properties) {
        if (property.type === 'SpreadElement') {
          current = headersInitHasNoStore(sourceCode, property.argument, new Set(seen), current);
          continue;
        }
        if (property.type !== 'Property') continue;
        const name = propertyKeyName(sourceCode, property, seen);
        if (property.computed && name === null) {
          current = false;
          continue;
        }
        if (name === null || !isCacheControlName(name)) continue;
        current = headerValueProvidesNoStore(
          sourceCode,
          property.value as ESTree.Expression,
          new Set()
        );
      }
      return current;
    }
    case 'NewExpression': {
      const callee = unwrap(target.callee);
      if (callee.type !== 'Identifier' || callee.name !== 'Headers') return false;
      const argument = target.arguments[0];
      if (argument === undefined || argument.type === 'SpreadElement') return initial;
      return headersInitHasNoStore(sourceCode, argument, new Set(seen), initial);
    }
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (callee.type !== 'Identifier' || callee.name !== 'Headers') return false;
      const argument = target.arguments[0];
      if (argument === undefined || argument.type === 'SpreadElement') return initial;
      return headersInitHasNoStore(sourceCode, argument, new Set(seen), initial);
    }
    case 'ArrayExpression': {
      let current = initial;
      for (const element of target.elements) {
        if (element === null) continue;
        if (element.type === 'SpreadElement') {
          current = headersInitHasNoStore(sourceCode, element.argument, new Set(seen), current);
          continue;
        }
        const entry = unwrap(element);
        if (entry.type !== 'ArrayExpression') {
          current = false;
          continue;
        }
        const nameNode = entry.elements[0];
        if (nameNode === null || nameNode === undefined || nameNode.type === 'SpreadElement') {
          current = false;
          continue;
        }
        const name = stringLiteralValue(sourceCode, nameNode, new Set());
        if (name === null) {
          current = false;
          continue;
        }
        if (!isCacheControlName(name)) continue;
        const valueNode = entry.elements[1];
        if (valueNode === null || valueNode === undefined || valueNode.type === 'SpreadElement') {
          current = false;
          continue;
        }
        current = headerValueProvidesNoStore(sourceCode, valueNode, new Set());
      }
      return current;
    }
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable === null || !hasAnalyzableLocalDefinition(variable)) return false;
      const initializers = variableInitializers(variable);
      if (initializers.length === 0) return false;
      return initializers.every(initializer =>
        headersInitHasNoStore(sourceCode, initializer, new Set(seen), initial)
      );
    }
    case 'ConditionalExpression':
      return (
        headersInitHasNoStore(sourceCode, target.consequent, new Set(seen), initial) &&
        headersInitHasNoStore(sourceCode, target.alternate, new Set(seen), initial)
      );
    case 'LogicalExpression':
      return (
        headersInitHasNoStore(sourceCode, target.left, new Set(seen), initial) &&
        headersInitHasNoStore(sourceCode, target.right, new Set(seen), initial)
      );
    default:
      return false;
  }
}

/**
 * Returns whether a ResponseInit expression leaves an effective `headers`
 * option whose Cache-Control includes no-store, given whether an enclosing
 * object spread already provided one.
 */
function optionsHasNoStoreHeaders(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<object>,
  initial: boolean
): boolean {
  const target = unwrap(expression);
  if (seen.has(target)) return false;
  seen.add(target);
  switch (target.type) {
    case 'ObjectExpression': {
      let current = initial;
      for (const property of target.properties) {
        if (property.type === 'SpreadElement') {
          current = optionsHasNoStoreHeaders(sourceCode, property.argument, new Set(seen), current);
          continue;
        }
        if (property.type !== 'Property') continue;
        const name = propertyKeyName(sourceCode, property, seen);
        if (property.computed && name === null) {
          current = false;
          continue;
        }
        if (name !== 'headers') continue;
        current = headersInitHasNoStore(
          sourceCode,
          property.value as ESTree.Expression,
          new Set(),
          false
        );
      }
      return current;
    }
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable === null || !hasAnalyzableLocalDefinition(variable)) return false;
      const initializers = variableInitializers(variable);
      if (initializers.length === 0) return false;
      return initializers.every(initializer =>
        optionsHasNoStoreHeaders(sourceCode, initializer, new Set(seen), initial)
      );
    }
    case 'ConditionalExpression':
      return (
        optionsHasNoStoreHeaders(sourceCode, target.consequent, new Set(seen), initial) &&
        optionsHasNoStoreHeaders(sourceCode, target.alternate, new Set(seen), initial)
      );
    case 'LogicalExpression':
      return (
        optionsHasNoStoreHeaders(sourceCode, target.left, new Set(seen), initial) &&
        optionsHasNoStoreHeaders(sourceCode, target.right, new Set(seen), initial)
      );
    default:
      return false;
  }
}

function isJsonResponseCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'json') return false;
  const object = unwrap(target.object as ESTree.Expression);
  return (
    object.type === 'Identifier' && (object.name === 'NextResponse' || object.name === 'Response')
  );
}

/** Require credential-bearing JSON API responses to set Cache-Control: no-store. */
export const requireNoStoreOnCredentialsRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require NextResponse.json and Response.json calls that return credentials to set a Cache-Control header containing no-store.',
    },
    messages: {
      requireNoStore:
        "Add headers: { 'Cache-Control': 'no-store' } to this credential-returning JSON response so browsers and intermediaries never cache it.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isJsonResponseCallee(node.callee)) return;
        const { sourceCode } = context;
        const payload = node.arguments[0];
        if (payload === undefined || payload.type === 'SpreadElement') return;
        if (!expressionHasCredentialPayload(sourceCode, payload, new Set(), true, true)) return;
        const options = node.arguments[1];
        if (
          options !== undefined &&
          options.type !== 'SpreadElement' &&
          optionsHasNoStoreHeaders(sourceCode, options, new Set(), false)
        ) {
          return;
        }
        context.report({ node, messageId: 'requireNoStore' });
      },
    };
  },
});
