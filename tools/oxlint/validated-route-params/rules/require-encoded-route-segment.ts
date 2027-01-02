import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const ENCODERS = new Set(['encodeRouteSegment']);
const HREF_PREFIX_NAME = /(?:^|_)HREF_PREFIX$/;
const HREF_NAME = /(?:^|_)HREF$/;
const PATH_NAME = /(?:^|_)PATH$/;
const TEST_FILE_PATTERN = /\.(?:test|spec)[.-]|(?:^|[\\/])__(?:tests|mocks)__[\\/]/;

function unwrapExpression(expression: ESTree.Expression): ESTree.Expression {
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
        current = (current as { readonly expression: ESTree.Expression }).expression;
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

function isImportedVariable(variable: Variable): boolean {
  return variable.defs.length === 1 && variable.defs[0]?.type === 'ImportBinding';
}

function isImportedNamedIdentifier(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  pattern: RegExp
): boolean {
  const unwrapped = unwrapExpression(expression);
  if (unwrapped.type !== 'Identifier') return false;
  if (!pattern.test(unwrapped.name)) return false;
  const variable = resolveVariable(sourceCode, unwrapped as unknown as ESTree.IdentifierReference);
  return variable !== null && isImportedVariable(variable);
}

function isHrefPrefixIdentifier(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  return isImportedNamedIdentifier(sourceCode, expression, HREF_PREFIX_NAME);
}

function isHrefIdentifier(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  return isImportedNamedIdentifier(sourceCode, expression, HREF_NAME);
}

function isPathIdentifier(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  return isImportedNamedIdentifier(sourceCode, expression, PATH_NAME);
}

function isStaticRoutePrefix(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  return (
    isHrefPrefixIdentifier(sourceCode, expression) ||
    isHrefIdentifier(sourceCode, expression) ||
    isPathIdentifier(sourceCode, expression)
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

function isEncodingCall(expression: ESTree.Expression): boolean {
  const unwrapped = unwrapExpression(expression);
  if (unwrapped.type !== 'CallExpression') return false;
  const callee = unwrapExpression(unwrapped.callee);
  return callee.type === 'Identifier' && ENCODERS.has(callee.name);
}

function isEncodingCallback(callback: ESTree.Expression | ESTree.SpreadElement): boolean {
  if (callback.type === 'SpreadElement') return false;
  const unwrapped = unwrapExpression(callback);
  if (unwrapped.type === 'Identifier') {
    return ENCODERS.has(unwrapped.name);
  }
  if (unwrapped.type !== 'ArrowFunctionExpression' && unwrapped.type !== 'FunctionExpression') {
    return false;
  }
  if (unwrapped.body.type !== 'BlockStatement') {
    return isEncodingCall(unwrapped.body);
  }
  if (unwrapped.body.body.length !== 1) return false;
  const [statement] = unwrapped.body.body;
  return (
    statement?.type === 'ReturnStatement' &&
    statement.argument !== null &&
    isEncodingCall(statement.argument)
  );
}

function isMapJoinEncoding(expression: ESTree.Expression): boolean {
  const call = unwrapExpression(expression);
  if (call.type !== 'CallExpression') return false;
  const callee = unwrapExpression(call.callee);
  if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'join') return false;
  if (call.arguments.length !== 1) return false;
  const [separator] = call.arguments;
  if (separator?.type !== 'Literal' || separator.value !== '/') return false;
  const mapCall = unwrapExpression(callee.object);
  if (mapCall.type !== 'CallExpression') return false;
  const mapCallee = unwrapExpression(mapCall.callee);
  if (mapCallee.type !== 'MemberExpression' || memberPropertyName(mapCallee) !== 'map') {
    return false;
  }
  if (mapCall.arguments.length !== 1) return false;
  const [callback] = mapCall.arguments;
  return callback !== undefined && isEncodingCallback(callback);
}

function resolveStaticString(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visitedVariables = new Set<Variable>()
): string | null {
  const unwrapped = unwrapExpression(expression);
  if (unwrapped.type === 'Literal') {
    return typeof unwrapped.value === 'string' ? unwrapped.value : null;
  }
  if (unwrapped.type === 'TemplateLiteral') {
    let value = '';
    for (let index = 0; index < unwrapped.quasis.length; index += 1) {
      const quasi = unwrapped.quasis[index];
      if (quasi !== undefined) {
        value += quasi.value.cooked ?? quasi.value.raw;
      }
      const part = unwrapped.expressions[index];
      if (part === undefined) continue;
      const resolved = resolveStaticString(sourceCode, part, visitedVariables);
      if (resolved === null) return null;
      value += resolved;
    }
    return value;
  }
  if (unwrapped.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, unwrapped as unknown as ESTree.IdentifierReference);
  if (variable === null || visitedVariables.has(variable)) return null;
  const declarator = variableDeclarator(variable);
  if (
    declarator === null ||
    declarator.init === null ||
    !isStableConstVariable(variable, declarator)
  ) {
    return null;
  }
  visitedVariables.add(variable);
  try {
    return resolveStaticString(sourceCode, declarator.init, visitedVariables);
  } finally {
    visitedVariables.delete(variable);
  }
}

function leadingStaticPath(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visitedVariables = new Set<Variable>()
): string | null {
  const unwrapped = unwrapExpression(expression);
  if (unwrapped.type === 'TemplateLiteral') {
    let value = '';
    for (let index = 0; index < unwrapped.quasis.length; index += 1) {
      const quasi = unwrapped.quasis[index];
      if (quasi !== undefined) {
        value += quasi.value.raw;
      }
      const part = unwrapped.expressions[index];
      if (part === undefined) continue;
      const resolved = resolveStaticString(sourceCode, part, visitedVariables);
      if (resolved !== null) {
        value += resolved;
        continue;
      }
      const leadingPart = leadingStaticPath(sourceCode, part, visitedVariables);
      if (leadingPart !== null) {
        value += leadingPart;
      }
      break;
    }
    return value.length > 0 ? value : null;
  }
  if (unwrapped.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, unwrapped as unknown as ESTree.IdentifierReference);
  if (variable === null || visitedVariables.has(variable)) return null;
  const declarator = variableDeclarator(variable);
  if (
    declarator === null ||
    declarator.init === null ||
    !isStableConstVariable(variable, declarator)
  ) {
    return null;
  }
  visitedVariables.add(variable);
  try {
    return leadingStaticPath(sourceCode, declarator.init, visitedVariables);
  } finally {
    visitedVariables.delete(variable);
  }
}

function isRouteLikeTemplate(sourceCode: SourceCode, template: ESTree.TemplateLiteral): boolean {
  let leading = '';
  for (let index = 0; index < template.quasis.length; index += 1) {
    const quasi = template.quasis[index];
    if (quasi !== undefined) {
      leading += quasi.value.raw;
      if (leading.startsWith('/(')) return true;
    }
    const expression = template.expressions[index];
    if (expression === undefined) break;
    const resolved = resolveStaticString(sourceCode, expression);
    if (resolved !== null) {
      leading += resolved;
      if (leading.startsWith('/(')) return true;
      continue;
    }
    if (
      isHrefPrefixIdentifier(sourceCode, expression) ||
      isHrefIdentifier(sourceCode, expression)
    ) {
      return true;
    }
    if (
      isPathIdentifier(sourceCode, expression) &&
      (template.quasis[index + 1]?.value.raw ?? '').startsWith('/')
    ) {
      return true;
    }
    const expressionLeading = leadingStaticPath(sourceCode, expression);
    if (expressionLeading !== null) {
      return `${leading}${expressionLeading}`.startsWith('/(');
    }
    return false;
  }
  return leading.startsWith('/(');
}

function isSafeTemplate(
  sourceCode: SourceCode,
  template: ESTree.TemplateLiteral,
  visitedVariables: Set<Variable>
): boolean {
  let inQueryOrFragment = false;
  for (let index = 0; index < template.quasis.length; index += 1) {
    const quasi = template.quasis[index];
    if (quasi !== undefined && (quasi.value.raw.includes('?') || quasi.value.raw.includes('#'))) {
      inQueryOrFragment = true;
    }
    const expression = template.expressions[index];
    if (expression === undefined) continue;
    const resolved = resolveStaticString(sourceCode, expression);
    if (resolved !== null) {
      if (resolved.includes('?') || resolved.includes('#')) {
        inQueryOrFragment = true;
      }
      continue;
    }
    if (isStaticRoutePrefix(sourceCode, expression)) continue;
    if (inQueryOrFragment) continue;
    if (!isSafeExpression(sourceCode, expression, visitedVariables)) return false;
  }
  return true;
}

function isSafeExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visitedVariables = new Set<Variable>()
): boolean {
  if (isEncodingCall(expression) || isMapJoinEncoding(expression)) return true;
  if (resolveStaticString(sourceCode, expression) !== null) return true;
  if (isStaticRoutePrefix(sourceCode, expression)) return true;
  const unwrapped = unwrapExpression(expression);
  if (unwrapped.type === 'ConditionalExpression') {
    return (
      isSafeExpression(sourceCode, unwrapped.consequent, visitedVariables) &&
      isSafeExpression(sourceCode, unwrapped.alternate, visitedVariables)
    );
  }
  if (unwrapped.type === 'LogicalExpression') {
    return (
      isSafeExpression(sourceCode, unwrapped.left, visitedVariables) &&
      isSafeExpression(sourceCode, unwrapped.right, visitedVariables)
    );
  }
  if (unwrapped.type === 'TemplateLiteral') {
    return isSafeTemplate(sourceCode, unwrapped, visitedVariables);
  }
  if (unwrapped.type !== 'Identifier') return false;
  const variable = resolveVariable(sourceCode, unwrapped as unknown as ESTree.IdentifierReference);
  if (variable === null || visitedVariables.has(variable)) return false;
  const declarator = variableDeclarator(variable);
  if (
    declarator === null ||
    declarator.init === null ||
    !isStableConstVariable(variable, declarator)
  ) {
    return false;
  }
  visitedVariables.add(variable);
  try {
    return isSafeExpression(sourceCode, declarator.init, visitedVariables);
  } finally {
    visitedVariables.delete(variable);
  }
}

/**
 * Require dynamic Expo Router path segments interpolated into route templates
 * to be percent-encoded with `encodeRouteSegment`, so deep-link values cannot
 * add path separators, query parameters, or fragments.
 */
export const requireEncodedRouteSegmentRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require dynamic route segments interpolated into route path templates to be encoded with encodeRouteSegment.',
    },
    messages: {
      requireEncodedRouteSegment:
        'Encode dynamic route segment "{{name}}" with encodeRouteSegment before interpolating it into a route path.',
    },
  },
  createOnce(context) {
    const isTestFile = () => TEST_FILE_PATTERN.test(context.filename);
    const inspectedTemplates = new WeakSet<ESTree.TemplateLiteral>();

    const inspectTemplate = (template: ESTree.TemplateLiteral, force = false) => {
      if (isTestFile()) return;
      if (inspectedTemplates.has(template)) return;
      inspectedTemplates.add(template);
      const routeLike = isRouteLikeTemplate(context.sourceCode, template);
      if (!routeLike && !force) return;
      let inQueryOrFragment = false;
      let endsWithSlash = false;
      for (let index = 0; index < template.quasis.length; index += 1) {
        const quasi = template.quasis[index];
        if (quasi !== undefined) {
          const raw = quasi.value.raw;
          if (raw.includes('?') || raw.includes('#')) {
            inQueryOrFragment = true;
          }
          if (raw.length > 0) {
            endsWithSlash = raw.endsWith('/');
          }
        }
        if (index >= template.expressions.length) continue;
        const expression = template.expressions[index];
        if (expression === undefined) continue;
        const resolved = resolveStaticString(context.sourceCode, expression);
        if (resolved !== null) {
          if (resolved.includes('?') || resolved.includes('#')) {
            inQueryOrFragment = true;
          }
          if (resolved.length > 0) {
            endsWithSlash = resolved.endsWith('/');
          }
          continue;
        }
        if (isStaticRoutePrefix(context.sourceCode, expression)) {
          endsWithSlash = isHrefPrefixIdentifier(context.sourceCode, expression);
          continue;
        }
        const reportCandidate = force || routeLike || endsWithSlash;
        endsWithSlash = false;
        if (inQueryOrFragment) continue;
        if (reportCandidate && !isSafeExpression(context.sourceCode, expression)) {
          context.report({
            node: expression,
            messageId: 'requireEncodedRouteSegment',
            data: { name: context.sourceCode.getText(expression) },
          });
        }
      }
    };

    const collectTemplates = (expression: ESTree.Expression): ESTree.TemplateLiteral[] => {
      const unwrapped = unwrapExpression(expression);
      switch (unwrapped.type) {
        case 'TemplateLiteral':
          return [unwrapped];
        case 'ConditionalExpression':
          return [
            ...collectTemplates(unwrapped.consequent),
            ...collectTemplates(unwrapped.alternate),
          ];
        case 'LogicalExpression':
          return [...collectTemplates(unwrapped.left), ...collectTemplates(unwrapped.right)];
        default:
          return [];
      }
    };

    const isHrefType = (typeNode: ESTree.TSType | null | undefined): boolean => {
      if (typeNode === null || typeNode === undefined || typeNode.type !== 'TSTypeReference') {
        return false;
      }
      const typeName = typeNode.typeName;
      return typeName.type === 'Identifier' && typeName.name === 'Href';
    };

    return {
      TemplateLiteral(template) {
        inspectTemplate(template);
      },
      TSAsExpression(node) {
        if (!isHrefType(node.typeAnnotation)) return;
        for (const template of collectTemplates(node.expression)) {
          inspectTemplate(template, true);
        }
      },
    };
  },
});
