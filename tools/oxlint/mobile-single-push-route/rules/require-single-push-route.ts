import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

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

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

function isUseRouterCall(expression: ESTree.Expression): boolean {
  const target = unwrapExpression(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrapExpression(target.callee);
  return callee.type === 'Identifier' && callee.name === 'useRouter';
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

function isRouterBinding(sourceCode: SourceCode, identifier: ESTree.IdentifierReference): boolean {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null) return false;
  return variable.defs.some(definition => {
    if (definition.type !== 'Variable') return false;
    const declarator = definition.node;
    if (declarator.type !== 'VariableDeclarator' || declarator.init === null) return false;
    return isUseRouterCall(declarator.init);
  });
}

function isUseRouterObject(
  sourceCode: SourceCode,
  object: ESTree.Expression | ESTree.Super
): boolean {
  if (object.type === 'Super') return false;
  const target = unwrapExpression(object);
  if (target.type === 'Identifier') return isRouterBinding(sourceCode, target);
  return isUseRouterCall(target);
}

function isOnPressAttribute(node: ESTree.JSXAttribute): boolean {
  return (
    node.name.type === 'JSXIdentifier' &&
    node.name.name === 'onPress' &&
    node.value?.type === 'JSXExpressionContainer'
  );
}

/**
 * Require route pushes from JSX `onPress` handlers to go through the shared
 * single-push guard (`useSinglePushRoute` / `pushOnce`) so a fast double tap
 * cannot push the same route twice.
 */
export const requireSinglePushRouteRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow direct useRouter().push calls inside JSX onPress handlers; use the single-push route guard instead.',
    },
    messages: {
      requireSinglePushRoute:
        'Use the single-push guard (useSinglePushRoute / pushOnce) instead of calling router.push directly in an onPress handler so a fast double tap cannot push the same route twice.',
    },
  },
  createOnce(context) {
    let onPressDepth = 0;

    return {
      JSXAttribute(node) {
        if (isOnPressAttribute(node)) onPressDepth += 1;
      },
      'JSXAttribute:exit'(node) {
        if (isOnPressAttribute(node)) onPressDepth -= 1;
      },
      CallExpression(node) {
        if (onPressDepth === 0) return;
        const callee = unwrapExpression(node.callee);
        if (callee.type !== 'MemberExpression') return;
        if (memberPropertyName(callee) !== 'push') return;
        if (!isUseRouterObject(context.sourceCode, callee.object)) return;
        context.report({ node, messageId: 'requireSinglePushRoute' });
      },
    };
  },
});
