import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const ENCODERS = new Set(['encodeRouteSegment', 'encodeURIComponent']);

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

function isEncodedExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visitedVariables = new Set<Variable>()
): boolean {
  if (isEncodingCall(expression) || isMapJoinEncoding(expression)) return true;
  const unwrapped = unwrapExpression(expression);
  if (unwrapped.type === 'ConditionalExpression') {
    return (
      isEncodedExpression(sourceCode, unwrapped.consequent, visitedVariables) &&
      isEncodedExpression(sourceCode, unwrapped.alternate, visitedVariables)
    );
  }
  if (unwrapped.type === 'LogicalExpression') {
    return (
      isEncodedExpression(sourceCode, unwrapped.left, visitedVariables) &&
      isEncodedExpression(sourceCode, unwrapped.right, visitedVariables)
    );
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
    return isEncodedExpression(sourceCode, declarator.init, visitedVariables);
  } finally {
    visitedVariables.delete(variable);
  }
}

function collectHrefTemplates(expression: ESTree.Expression): ESTree.TemplateLiteral[] {
  const unwrapped = unwrapExpression(expression);
  switch (unwrapped.type) {
    case 'TemplateLiteral':
      return [unwrapped];
    case 'ConditionalExpression':
      return [
        ...collectHrefTemplates(unwrapped.consequent),
        ...collectHrefTemplates(unwrapped.alternate),
      ];
    case 'LogicalExpression':
      return [...collectHrefTemplates(unwrapped.left), ...collectHrefTemplates(unwrapped.right)];
    default:
      return [];
  }
}

function isHrefType(typeNode: ESTree.TSType | null | undefined): boolean {
  if (typeNode === null || typeNode === undefined || typeNode.type !== 'TSTypeReference') {
    return false;
  }
  const typeName = typeNode.typeName;
  return typeName.type === 'Identifier' && typeName.name === 'Href';
}

/**
 * Require dynamic Expo Router path segments interpolated into an `Href`
 * template literal to be percent-encoded, so deep-link values cannot add path
 * separators, query parameters, or fragments.
 */
export const requireEncodedRouteSegmentRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require dynamic route segments interpolated into an Href template literal to be encoded with encodeRouteSegment or encodeURIComponent.',
    },
    messages: {
      requireEncodedRouteSegment:
        'Encode dynamic route segment "{{name}}" with encodeRouteSegment or encodeURIComponent before interpolating it into an Href.',
    },
  },
  createOnce(context) {
    return {
      TSAsExpression(node) {
        if (!isHrefType(node.typeAnnotation)) return;
        for (const template of collectHrefTemplates(node.expression)) {
          let inQueryOrFragment = false;
          for (let index = 0; index < template.quasis.length; index += 1) {
            const quasi = template.quasis[index];
            if (quasi === undefined) continue;
            const raw = quasi.value.raw;
            if (raw.includes('?') || raw.includes('#')) {
              inQueryOrFragment = true;
            }
            if (index >= template.expressions.length) continue;
            if (inQueryOrFragment || !raw.endsWith('/')) continue;
            const expression = template.expressions[index];
            if (expression === undefined || isEncodedExpression(context.sourceCode, expression)) {
              continue;
            }
            context.report({
              node: expression,
              messageId: 'requireEncodedRouteSegment',
              data: { name: context.sourceCode.getText(expression) },
            });
          }
        }
      },
    };
  },
});
