import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const REQUEST_IDENTIFIERS = new Set(['request', 'req']);
const REDIRECT_OBJECTS = new Set(['NextResponse', 'Response']);
const HEADER_LOCATION_SETTERS = new Set(['set', 'append']);
const TRANSPARENT_EXPRESSION_WRAPPER_TYPES = new Set([
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSTypeAssertion',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
]);

type ResolutionFrame = {
  variable: Variable;
  tainted: boolean;
};

type ResolutionContext = {
  sourceCode: SourceCode;
  visiting: Set<Variable>;
  frames: ResolutionFrame[];
  caches: Map<string, Map<Variable, boolean>>;
};

function createResolutionContext(sourceCode: SourceCode): ResolutionContext {
  return {
    sourceCode,
    visiting: new Set(),
    frames: [],
    caches: new Map(),
  };
}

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

function outermostTransparentExpression(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  for (;;) {
    const parent = current.parent;
    if (
      parent === undefined ||
      parent === null ||
      !TRANSPARENT_EXPRESSION_WRAPPER_TYPES.has(parent.type)
    ) {
      return current;
    }
    if ((parent as { expression?: ESTree.Node }).expression !== current) return current;
    current = parent as unknown as ESTree.Expression;
  }
}

function staticStringValue(
  expression: ESTree.Expression,
  context: ResolutionContext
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
    const variable = resolveVariable(
      context.sourceCode,
      target as unknown as ESTree.IdentifierReference
    );
    if (variable === null || context.visiting.has(variable)) return null;
    const declarator = variableDeclarator(variable);
    if (
      declarator === null ||
      declarator.init === null ||
      declarator.id.type !== 'Identifier' ||
      !isStableVariable(variable, declarator)
    ) {
      return null;
    }
    context.visiting.add(variable);
    try {
      return staticStringValue(declarator.init, context);
    } finally {
      context.visiting.delete(variable);
    }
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

function resolveIdentifierResult(
  identifier: ESTree.Identifier,
  context: ResolutionContext,
  cacheKey: string,
  check: (initializer: ESTree.Expression) => boolean
): boolean {
  const variable = resolveVariable(
    context.sourceCode,
    identifier as unknown as ESTree.IdentifierReference
  );
  if (variable === null) return false;
  const declarator = variableDeclarator(variable);
  if (
    declarator === null ||
    declarator.init === null ||
    declarator.id.type !== 'Identifier' ||
    !isStableVariable(variable, declarator)
  ) {
    return false;
  }
  if (context.visiting.has(variable)) {
    const targetIndex = context.frames.findIndex(frame => frame.variable === variable);
    if (targetIndex !== -1) {
      for (let index = targetIndex + 1; index < context.frames.length; index += 1) {
        const frame = context.frames[index];
        if (frame !== undefined) frame.tainted = true;
      }
    }
    return false;
  }
  let cache = context.caches.get(cacheKey);
  if (cache === undefined) {
    cache = new Map();
    context.caches.set(cacheKey, cache);
  }
  const cached = cache.get(variable);
  if (cached !== undefined) return cached;

  const frame: ResolutionFrame = { variable, tainted: false };
  context.visiting.add(variable);
  context.frames.push(frame);
  try {
    const result = check(declarator.init);
    if (result || !frame.tainted) {
      cache.set(variable, result);
    }
    return result;
  } finally {
    context.frames.pop();
    context.visiting.delete(variable);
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

function isUrlWithIncomingOrigin(
  expression: ESTree.Expression,
  context: ResolutionContext
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return resolveIdentifierResult(target, context, 'urlWithIncomingOrigin', initializer =>
      isUrlWithIncomingOrigin(initializer, context)
    );
  }
  if (target.type !== 'NewExpression' || !isUrlConstructor(target.callee)) return false;
  const [first, second] = target.arguments;
  if (first === undefined || first.type === 'SpreadElement') return false;
  if (second === undefined) {
    return isRequestOriginDerivedString(first, context);
  }
  if (second.type === 'SpreadElement') return false;
  return (
    isRequestOriginDerivedString(first, context) || isRequestOriginDerivedString(second, context)
  );
}

function isRequestOriginDerivedString(
  expression: ESTree.Expression,
  context: ResolutionContext
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return resolveIdentifierResult(target, context, 'originDerived', initializer =>
      isRequestOriginDerivedString(initializer, context)
    );
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    const object = target.object as ESTree.Expression;
    if (property === 'url' || property === 'nextUrl') {
      return isRequestIdentifier(object);
    }
    if (property === 'href' || property === 'origin') {
      return isRequestOriginDerivedString(object, context);
    }
    return false;
  }
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    if (callee.type !== 'MemberExpression') return false;
    const method = memberPropertyName(callee);
    if (method !== 'clone' && method !== 'toString' && method !== 'toJSON') return false;
    return isRequestOriginDerivedString(callee.object as ESTree.Expression, context);
  }
  if (target.type === 'NewExpression') {
    return isUrlWithIncomingOrigin(target, context);
  }
  if (target.type === 'TemplateLiteral') {
    return target.expressions.some(item => isRequestOriginDerivedString(item, context));
  }
  if (target.type === 'BinaryExpression' && target.operator === '+') {
    return (
      isRequestOriginDerivedString(target.left, context) ||
      isRequestOriginDerivedString(target.right, context)
    );
  }
  if (target.type === 'LogicalExpression') {
    if (target.operator === '&&') {
      return isRequestOriginDerivedString(target.right, context);
    }
    return (
      isRequestOriginDerivedString(target.left, context) ||
      isRequestOriginDerivedString(target.right, context)
    );
  }
  if (target.type === 'ConditionalExpression') {
    return (
      isRequestOriginDerivedString(target.consequent, context) ||
      isRequestOriginDerivedString(target.alternate, context)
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

function propertyKeyName(property: ESTree.Property, context: ResolutionContext): string | null {
  if (property.computed) {
    return staticStringValue(property.key as ESTree.Expression, context);
  }
  const key = property.key as ESTree.Node;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function isIdentifierInHeadersContext(
  identifier: ESTree.IdentifierReference,
  context: ResolutionContext
): boolean {
  const reference = outermostTransparentExpression(identifier as unknown as ESTree.Expression);
  const parent = reference.parent;
  if (parent === undefined || parent === null) return false;
  if (parent.type === 'Property' && parent.parent?.type === 'ObjectExpression') {
    const isValueReference =
      parent.value === reference || (parent.shorthand && parent.key === identifier);
    if (!isValueReference) return false;
    return propertyKeyName(parent, context)?.toLowerCase() === 'headers';
  }
  if (parent.type === 'NewExpression') {
    const callee = unwrap(parent.callee as ESTree.Expression);
    return (
      callee.type === 'Identifier' &&
      /header/i.test(callee.name) &&
      parent.arguments.some(argument => argument === reference)
    );
  }
  if (
    parent.type === 'AssignmentExpression' &&
    parent.right === reference &&
    parent.left.type === 'MemberExpression'
  ) {
    return isHeadersLikeExpression(parent.left);
  }
  return false;
}

function isHeaderLikeVariableIdentifier(
  identifier: ESTree.Identifier,
  context: ResolutionContext
): boolean {
  if (/header/i.test(identifier.name)) return true;
  const variable =
    declaredVariable(context.sourceCode, identifier) ??
    resolveVariable(context.sourceCode, identifier as unknown as ESTree.IdentifierReference);
  if (variable === null) return false;
  return variable.references.some(reference =>
    isIdentifierInHeadersContext(reference.identifier, context)
  );
}

function isHeadersObjectExpression(
  objectExpression: ESTree.ObjectExpression,
  context: ResolutionContext
): boolean {
  const expression = outermostTransparentExpression(objectExpression);
  const parent = expression.parent;
  if (parent === undefined || parent === null) return false;
  if (parent.type === 'Property' && parent.parent?.type === 'ObjectExpression') {
    return (
      parent.value === expression && propertyKeyName(parent, context)?.toLowerCase() === 'headers'
    );
  }
  if (parent.type === 'NewExpression') {
    const callee = unwrap(parent.callee as ESTree.Expression);
    return (
      callee.type === 'Identifier' &&
      /header/i.test(callee.name) &&
      parent.arguments.some(argument => argument === expression)
    );
  }
  if (
    parent.type === 'VariableDeclarator' &&
    parent.init === expression &&
    parent.id.type === 'Identifier'
  ) {
    return isHeaderLikeVariableIdentifier(parent.id, context);
  }
  if (parent.type === 'AssignmentExpression' && parent.right === expression) {
    if (parent.left.type === 'Identifier') {
      return isHeaderLikeVariableIdentifier(parent.left, context);
    }
    if (parent.left.type === 'MemberExpression') {
      return isHeadersLikeExpression(parent.left);
    }
  }
  return false;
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
            isRequestOriginDerivedString(argument, createResolutionContext(context.sourceCode))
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
        const resolution = createResolutionContext(context.sourceCode);
        const name = staticStringValue(nameArgument, resolution);
        if (name?.toLowerCase() !== 'location') return;
        if (!isRequestOriginDerivedString(valueArgument, resolution)) return;
        context.report({ node: valueArgument, messageId: 'requestOriginLocation' });
      },
      Property(node: ESTree.Property) {
        if (node.parent?.type !== 'ObjectExpression') return;
        if (node.kind !== 'init') return;
        const resolution = createResolutionContext(context.sourceCode);
        if (propertyKeyName(node, resolution)?.toLowerCase() !== 'location') {
          return;
        }
        if (!isHeadersObjectExpression(node.parent, resolution)) return;
        const value = node.value;
        if (
          value.type === 'AssignmentPattern' ||
          value.type === 'ArrayPattern' ||
          value.type === 'ObjectPattern' ||
          value.type === 'RestElement'
        ) {
          return;
        }
        if (!isRequestOriginDerivedString(value, resolution)) return;
        context.report({ node: value, messageId: 'requestOriginLocation' });
      },
    };
  },
});
