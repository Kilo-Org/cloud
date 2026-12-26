import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const REQUEST_IDENTIFIERS = new Set(['request', 'req']);
const REDIRECT_OBJECTS = new Set(['NextResponse', 'Response']);
const HEADER_LOCATION_SETTERS = new Set(['set', 'append']);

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

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

function staticStringValue(expression: ESTree.Expression): string | null {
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
  return null;
}

function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) {
      return variable;
    }
    scope = scope.upper;
  }
  return null;
}

function variableDeclarator(variable: Variable): ESTree.VariableDeclarator | null {
  if (variable.defs.length !== 1) {
    return null;
  }
  const [definition] = variable.defs;
  return definition?.type === 'Variable' && definition.node.type === 'VariableDeclarator'
    ? definition.node
    : null;
}

function isStableVariable(variable: Variable, declarator: ESTree.VariableDeclarator): boolean {
  return (
    declarator.parent.type === 'VariableDeclaration' &&
    variable.references.every(reference => reference.init || !reference.isWrite())
  );
}

function checkIdentifierInitializer(
  identifier: ESTree.Identifier,
  sourceCode: SourceCode,
  visited: Set<Variable>,
  check: (initializer: ESTree.Expression) => boolean
): boolean {
  const variable = resolveVariable(sourceCode, identifier as unknown as ESTree.IdentifierReference);
  if (variable === null || visited.has(variable)) return false;
  const declarator = variableDeclarator(variable);
  if (declarator === null || declarator.init === null) return false;
  if (!isStableVariable(variable, declarator)) return false;
  visited.add(variable);
  try {
    return check(declarator.init);
  } finally {
    visited.delete(variable);
  }
}

function isRequestIdentifier(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  return target.type === 'Identifier' && REQUEST_IDENTIFIERS.has(target.name);
}

function isUrlConstructor(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') return target.name === 'URL';
  if (target.type !== 'MemberExpression' || memberPropertyName(target) !== 'URL') return false;
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && (object.name === 'globalThis' || object.name === 'window');
}

function isRequestNextUrlExpression(
  expression: ESTree.Expression,
  sourceCode: SourceCode,
  visited: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return checkIdentifierInitializer(target, sourceCode, visited, initializer =>
      isRequestNextUrlExpression(initializer, sourceCode, visited)
    );
  }
  if (target.type === 'MemberExpression') {
    return (
      memberPropertyName(target) === 'nextUrl' &&
      isRequestIdentifier(target.object as ESTree.Expression)
    );
  }
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    return (
      callee.type === 'MemberExpression' &&
      memberPropertyName(callee) === 'clone' &&
      isRequestNextUrlExpression(callee.object as ESTree.Expression, sourceCode, visited)
    );
  }
  return false;
}

function isIncomingRequestUrlString(
  expression: ESTree.Expression,
  sourceCode: SourceCode,
  visited: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return checkIdentifierInitializer(target, sourceCode, visited, initializer =>
      isIncomingRequestUrlString(initializer, sourceCode, visited)
    );
  }
  if (target.type !== 'MemberExpression') return false;
  const property = memberPropertyName(target);
  if (property === 'url') {
    return isRequestIdentifier(target.object as ESTree.Expression);
  }
  if (property === 'href') {
    return isRequestNextUrlExpression(target.object as ESTree.Expression, sourceCode, visited);
  }
  return false;
}

function isRequestOriginBase(
  expression: ESTree.Expression,
  sourceCode: SourceCode,
  visited: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return checkIdentifierInitializer(target, sourceCode, visited, initializer =>
      isRequestOriginBase(initializer, sourceCode, visited)
    );
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    const object = target.object as ESTree.Expression;
    if (property === 'url' || property === 'nextUrl') {
      return isRequestIdentifier(object);
    }
    if (property === 'href') {
      return (
        isRequestNextUrlExpression(object, sourceCode, visited) ||
        isUrlWithIncomingOrigin(object, sourceCode, visited)
      );
    }
    if (property === 'origin') {
      return (
        isRequestNextUrlExpression(object, sourceCode, visited) ||
        isUrlWithIncomingOrigin(object, sourceCode, visited)
      );
    }
    return false;
  }
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    if (callee.type !== 'MemberExpression') return false;
    const method = memberPropertyName(callee);
    if (method !== 'toString' && method !== 'toJSON') return false;
    const object = callee.object as ESTree.Expression;
    return (
      isRequestNextUrlExpression(object, sourceCode, visited) ||
      isUrlWithIncomingOrigin(object, sourceCode, visited)
    );
  }
  if (target.type === 'NewExpression') {
    return isUrlWithIncomingOrigin(target, sourceCode, visited);
  }
  return false;
}

function isExplicitRequestOriginString(
  expression: ESTree.Expression,
  sourceCode: SourceCode,
  visited: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || visited.has(variable)) return false;
    const declarator = variableDeclarator(variable);
    if (
      declarator === null ||
      declarator.init === null ||
      declarator.id.type !== 'Identifier' ||
      !isStableVariable(variable, declarator)
    ) {
      return false;
    }
    visited.add(variable);
    try {
      return isExplicitRequestOriginString(declarator.init, sourceCode, visited);
    } finally {
      visited.delete(variable);
    }
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    const object = target.object as ESTree.Expression;
    if (property === 'url' || property === 'nextUrl') {
      return isRequestIdentifier(object);
    }
    if (property === 'href' || property === 'origin') {
      return (
        isRequestNextUrlExpression(object, sourceCode, visited) ||
        isUrlWithIncomingOrigin(object, sourceCode, visited)
      );
    }
    return false;
  }
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    if (callee.type !== 'MemberExpression') return false;
    const method = memberPropertyName(callee);
    if (method !== 'toString' && method !== 'toJSON') return false;
    const object = callee.object as ESTree.Expression;
    return (
      isRequestNextUrlExpression(object, sourceCode, visited) ||
      isUrlWithIncomingOrigin(object, sourceCode, visited)
    );
  }
  if (target.type === 'NewExpression') {
    return isUrlWithIncomingOrigin(target, sourceCode, visited);
  }
  return false;
}

function isUrlWithIncomingOrigin(
  expression: ESTree.Expression,
  sourceCode: SourceCode,
  visited: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return checkIdentifierInitializer(target, sourceCode, visited, initializer =>
      isUrlWithIncomingOrigin(initializer, sourceCode, visited)
    );
  }
  if (target.type !== 'NewExpression' || !isUrlConstructor(target.callee)) return false;
  const [first, second] = target.arguments;
  if (first === undefined || first.type === 'SpreadElement') return false;
  if (second === undefined) {
    return (
      isIncomingRequestUrlString(first, sourceCode, visited) ||
      isRequestNextUrlExpression(first, sourceCode, visited) ||
      isRequestOriginBase(first, sourceCode, visited)
    );
  }
  if (second.type === 'SpreadElement') return false;
  return (
    isExplicitRequestOriginString(first, sourceCode, visited) ||
    isRequestOriginBase(second, sourceCode, visited)
  );
}

function isRequestOriginDerivedString(
  expression: ESTree.Expression,
  sourceCode: SourceCode,
  visited: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return checkIdentifierInitializer(target, sourceCode, visited, initializer =>
      isRequestOriginDerivedString(initializer, sourceCode, visited)
    );
  }
  if (isRequestOriginBase(target, sourceCode, visited)) return true;
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    if (property !== 'href') return false;
    const object = target.object as ESTree.Expression;
    return (
      isRequestNextUrlExpression(object, sourceCode, visited) ||
      isUrlWithIncomingOrigin(object, sourceCode, visited)
    );
  }
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    if (callee.type !== 'MemberExpression') return false;
    const method = memberPropertyName(callee);
    if (method !== 'toString' && method !== 'toJSON') return false;
    const object = callee.object as ESTree.Expression;
    return (
      isRequestNextUrlExpression(object, sourceCode, visited) ||
      isUrlWithIncomingOrigin(object, sourceCode, visited)
    );
  }
  if (target.type === 'TemplateLiteral') {
    return target.expressions.some(expression =>
      isRequestOriginDerivedString(expression, sourceCode, visited)
    );
  }
  if (target.type === 'BinaryExpression' && target.operator === '+') {
    return (
      isRequestOriginDerivedString(target.left, sourceCode, visited) ||
      isRequestOriginDerivedString(target.right, sourceCode, visited)
    );
  }
  if (target.type === 'LogicalExpression') {
    return (
      isRequestOriginDerivedString(target.left, sourceCode, visited) ||
      isRequestOriginDerivedString(target.right, sourceCode, visited)
    );
  }
  if (target.type === 'ConditionalExpression') {
    return (
      isRequestOriginDerivedString(target.consequent, sourceCode, visited) ||
      isRequestOriginDerivedString(target.alternate, sourceCode, visited)
    );
  }
  return false;
}

function isRedirectCall(node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee as ESTree.Expression);
  if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'redirect') {
    return false;
  }
  const object = unwrap(callee.object as ESTree.Expression);
  return object.type === 'Identifier' && REDIRECT_OBJECTS.has(object.name);
}

function isHeadersLikeExpression(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') return /header/i.test(target.name);
  if (target.type === 'MemberExpression') {
    return /header/i.test(memberPropertyName(target) ?? '');
  }
  if (target.type === 'NewExpression') {
    const callee = unwrap(target.callee);
    return callee.type === 'Identifier' && /header/i.test(callee.name);
  }
  return false;
}

function headerLocationPropertyName(
  property: ESTree.Property,
  sourceCode: SourceCode
): string | null {
  const key = property.key as ESTree.Node;
  if (property.computed) {
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    if (key.type === 'Identifier') {
      let resolved: string | null = null;
      checkIdentifierInitializer(
        key as unknown as ESTree.Identifier,
        sourceCode,
        new Set(),
        initializer => {
          resolved = staticStringValue(initializer);
          return resolved !== null;
        }
      );
      return resolved;
    }
    return null;
  }
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

/**
 * Forbid redirect responses and Location headers built from the incoming
 * request URL origin. The dev server may bind a wildcard host and proxies
 * terminate TLS, so a request-derived origin can differ from the browser origin and drop
 * host-scoped cookies. Build redirects from APP_URL or relative Location paths.
 */
export const noRequestOriginRedirectRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow redirects and Location headers built from the incoming request URL origin; use APP_URL or a relative Location path instead.',
    },
    messages: {
      requestOriginRedirect:
        'Redirect URL is built from the incoming request URL origin. Build it from APP_URL or return a relative Location path so the browser stays on the configured app origin.',
      requestOriginLocation:
        'Location header is built from the incoming request URL origin. Build it from APP_URL or use a relative Location path so the browser stays on the configured app origin.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node: ESTree.CallExpression) {
        if (isRedirectCall(node)) {
          const [argument] = node.arguments;
          if (
            argument !== undefined &&
            argument.type !== 'SpreadElement' &&
            isRequestOriginDerivedString(argument, context.sourceCode, new Set())
          ) {
            context.report({ node: argument, messageId: 'requestOriginRedirect' });
          }
          return;
        }
        const callee = unwrap(node.callee as ESTree.Expression);
        if (callee.type !== 'MemberExpression') return;
        const method = memberPropertyName(callee);
        if (method === null || !HEADER_LOCATION_SETTERS.has(method)) return;
        if (!isHeadersLikeExpression(callee.object as ESTree.Expression)) return;
        const [nameArgument, valueArgument] = node.arguments;
        if (
          nameArgument === undefined ||
          nameArgument.type === 'SpreadElement' ||
          valueArgument === undefined ||
          valueArgument.type === 'SpreadElement'
        ) {
          return;
        }
        const name = staticStringValue(nameArgument);
        if (name?.toLowerCase() !== 'location') return;
        if (!isRequestOriginDerivedString(valueArgument, context.sourceCode, new Set())) return;
        context.report({ node: valueArgument, messageId: 'requestOriginLocation' });
      },
      Property(node: ESTree.Property) {
        if (node.parent?.type !== 'ObjectExpression') return;
        if (node.kind !== 'init') return;
        if (headerLocationPropertyName(node, context.sourceCode)?.toLowerCase() !== 'location') {
          return;
        }
        const value = node.value;
        if (
          value.type === 'AssignmentPattern' ||
          value.type === 'ArrayPattern' ||
          value.type === 'ObjectPattern' ||
          value.type === 'RestElement'
        ) {
          return;
        }
        if (!isRequestOriginDerivedString(value, context.sourceCode, new Set())) return;
        context.report({ node: value, messageId: 'requestOriginLocation' });
      },
    };
  },
});
