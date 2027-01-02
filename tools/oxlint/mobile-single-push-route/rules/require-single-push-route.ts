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

function propertyKeyName(property: ESTree.BindingProperty): string | null {
  const key = property.key as ESTree.Node;
  if (property.computed) {
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    if (key.type === 'Identifier') return key.name;
    return null;
  }
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function isUseRouterCall(expression: ESTree.Expression): boolean {
  const target = unwrapExpression(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrapExpression(target.callee);
  return callee.type === 'Identifier' && callee.name === 'useRouter';
}

function isExpoRouterDynamicImport(expression: ESTree.Expression): boolean {
  const target = unwrapExpression(expression);
  if (target.type !== 'AwaitExpression') return false;
  const argument = unwrapExpression(target.argument);
  if (argument.type !== 'ImportExpression') return false;
  const source = unwrapExpression(argument.source);
  return source.type === 'Literal' && source.value === 'expo-router';
}

function patternPropertyLocalName(
  pattern: ESTree.BindingPattern,
  propertyName: string
): string | null {
  const target = pattern.type === 'AssignmentPattern' ? pattern.left : pattern;
  if (target.type !== 'ObjectPattern') return null;
  for (const property of target.properties) {
    if (property.type !== 'Property') continue;
    if (propertyKeyName(property) !== propertyName) continue;
    const value = property.value;
    if (value.type === 'Identifier') return value.name;
    if (value.type === 'AssignmentPattern' && value.left.type === 'Identifier') {
      return value.left.name;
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
    if (declarator.id.type === 'Identifier') {
      return isUseRouterCall(declarator.init);
    }
    if (patternPropertyLocalName(declarator.id, 'router') !== identifier.name) return false;
    return isExpoRouterDynamicImport(declarator.init);
  });
}

function isDestructuredPushBinding(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): boolean {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null) return false;
  return variable.defs.some(definition => {
    if (definition.type !== 'Variable') return false;
    const declarator = definition.node;
    if (declarator.type !== 'VariableDeclarator' || declarator.init === null) return false;
    if (!isUseRouterCall(declarator.init)) return false;
    return patternPropertyLocalName(declarator.id, 'push') === identifier.name;
  });
}

function isUseRouterObject(
  sourceCode: SourceCode,
  object: ESTree.Expression | ESTree.Super
): boolean {
  if (object.type === 'Super') return false;
  const target = unwrapExpression(object);
  if (target.type === 'Identifier') return isRouterBinding(sourceCode, target);
  if (isUseRouterCall(target)) return true;
  return false;
}

const SECONDARY_PRESS_ATTRIBUTES = new Set(['onLongPress', 'onPressIn', 'onPressOut']);

function isPressHandlerAttribute(node: ESTree.JSXAttribute): boolean {
  if (node.name.type !== 'JSXIdentifier' || node.value?.type !== 'JSXExpressionContainer') {
    return false;
  }
  const name = node.name.name;
  if (name === 'onPress') return true;
  if (!/^on[A-Z]/.test(name)) return false;
  return !SECONDARY_PRESS_ATTRIBUTES.has(name);
}

/**
 * Require route pushes from JSX press handlers to go through the shared
 * single-push guard (`useSinglePushRoute` / `pushOnce`) so a fast double tap
 * cannot push the same route twice.
 *
 * Recognizes `useRouter()` objects, destructured `push` bindings
 * (`const { push } = useRouter()` / `const { push: pushRoute } = useRouter()`),
 * and router objects obtained from a lazy `expo-router` dynamic import inside
 * the handler. Covers primary `onPress` attributes and custom `on*` callback
 * props passed inline to JSX components; extracted handler identifiers and the
 * secondary press lifecycle props (`onLongPress`, `onPressIn`, `onPressOut`)
 * remain out of scope.
 */
export const requireSinglePushRouteRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow direct router.push calls inside JSX press handlers; use the single-push route guard instead.',
    },
    messages: {
      requireSinglePushRoute:
        'Use the single-push guard (useSinglePushRoute / pushOnce) instead of calling router.push directly in a press handler so a fast double tap cannot push the same route twice.',
    },
  },
  createOnce(context) {
    let pressHandlerDepth = 0;

    return {
      JSXAttribute(node) {
        if (isPressHandlerAttribute(node)) pressHandlerDepth += 1;
      },
      'JSXAttribute:exit'(node) {
        if (isPressHandlerAttribute(node)) pressHandlerDepth -= 1;
      },
      CallExpression(node) {
        if (pressHandlerDepth === 0) return;
        const callee = unwrapExpression(node.callee);
        if (callee.type === 'Identifier') {
          if (!isDestructuredPushBinding(context.sourceCode, callee)) return;
          context.report({ node, messageId: 'requireSinglePushRoute' });
          return;
        }
        if (callee.type !== 'MemberExpression') return;
        if (memberPropertyName(callee) !== 'push') return;
        if (!isUseRouterObject(context.sourceCode, callee.object)) return;
        context.report({ node, messageId: 'requireSinglePushRoute' });
      },
    };
  },
});
