import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const EXCLUDED_JSON_RECEIVERS = new Set(['Response', 'NextResponse', 'request', 'req']);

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
  const property = unwrap(member.property as ESTree.Expression);
  if (property.type === 'Literal' && typeof property.value === 'string') {
    return property.value;
  }
  if (
    property.type === 'TemplateLiteral' &&
    property.expressions.length === 0 &&
    property.quasis.length === 1
  ) {
    const quasi = property.quasis[0];
    if (quasi === undefined) return null;
    const cooked = quasi.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
}

function transparentExpression(node: ESTree.Node): ESTree.Expression | null {
  switch (node.type) {
    case 'ParenthesizedExpression':
    case 'ChainExpression':
      return node.expression;
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      return (node as { expression: ESTree.Expression }).expression;
    default:
      return null;
  }
}

function wrapTransparentAncestors(node: ESTree.Node): ESTree.Node {
  let current = node;
  for (;;) {
    const parent = current.parent;
    if (parent == null) return current;
    if (transparentExpression(parent) !== current) return current;
    current = parent;
  }
}

function isFunctionNode(node: ESTree.Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function isAwaitedInTryCatch(awaitNode: ESTree.Node): boolean {
  let child: ESTree.Node = awaitNode;
  let current = awaitNode.parent;
  while (current != null) {
    if (isFunctionNode(current) || current.type === 'Program') {
      return false;
    }
    if (current.type === 'TryStatement' && current.handler !== null && current.block === child) {
      return true;
    }
    child = current;
    current = current.parent;
  }
  return false;
}

function isGuardedByTryCatch(node: ESTree.Node): boolean {
  let child: ESTree.Node = node;
  let current = node.parent;
  while (current != null) {
    if (isFunctionNode(current) || current.type === 'Program') {
      return false;
    }
    if (current.type === 'TryStatement' && current.handler !== null && current.block === child) {
      return true;
    }
    child = current;
    current = current.parent;
  }
  return false;
}

function hasDefinedHandler(
  argument: ESTree.Expression | ESTree.SpreadElement | undefined
): boolean {
  if (argument === undefined || argument.type === 'SpreadElement') return false;
  const target = unwrap(argument);
  if (target.type === 'Identifier' && target.name === 'undefined') return false;
  if (target.type === 'UnaryExpression' && target.operator === 'void') return false;
  if (target.type === 'Literal' && (target.value === null || target.value === undefined)) {
    return false;
  }
  return true;
}

function isJsonParseCall(node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== 'parse') return false;
  const object = unwrap(callee.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'JSON';
}

function isNonSerializerJsonCall(node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== 'json') return false;
  const object = unwrap(callee.object as ESTree.Expression);
  if (object.type === 'Identifier' && EXCLUDED_JSON_RECEIVERS.has(object.name)) {
    return false;
  }
  return true;
}

function enclosingCallForMember(member: ESTree.MemberExpression): ESTree.CallExpression | null {
  const wrapped = wrapTransparentAncestors(member);
  const parent = wrapped.parent;
  if (parent == null || parent.type !== 'CallExpression') return null;
  return parent.callee === wrapped ? parent : null;
}

function isGuardedJsonCall(node: ESTree.CallExpression): boolean {
  let current: ESTree.Node = node;
  for (;;) {
    const wrapped = wrapTransparentAncestors(current);
    const parent = wrapped.parent;
    if (parent == null) return false;

    if (parent.type === 'AwaitExpression') {
      return isAwaitedInTryCatch(parent);
    }

    if (parent.type !== 'MemberExpression') return false;
    if (unwrap(parent.object as ESTree.Expression) !== current) return false;

    const method = memberPropertyName(parent);
    if (method !== 'then' && method !== 'catch' && method !== 'finally') return false;

    const call = enclosingCallForMember(parent);
    if (call === null) return false;

    if (method === 'catch' && hasDefinedHandler(call.arguments[0])) return true;
    if (method === 'then' && hasDefinedHandler(call.arguments[1])) return true;
    current = call;
  }
}

/**
 * Require response/webhook .json() calls in route handlers to handle
 * rejections, and JSON.parse() calls to run inside try/catch.
 */
export const requireGuardedRouteJsonRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require non-serializer .json() calls in route handlers to handle rejections and JSON.parse() calls to run inside try { ... } catch.',
    },
    messages: {
      requireGuardedRouteJson:
        'Handle .json() rejection with .catch(...), .then(onFulfilled, onRejected), or await inside try { ... } catch.',
      requireGuardedJsonParse:
        'Wrap JSON.parse() in a try { ... } catch block in the same function.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (isJsonParseCall(node)) {
          if (!isGuardedByTryCatch(node)) {
            context.report({ node, messageId: 'requireGuardedJsonParse' });
          }
          return;
        }
        if (!isNonSerializerJsonCall(node)) return;
        if (isGuardedJsonCall(node)) return;
        context.report({ node, messageId: 'requireGuardedRouteJson' });
      },
    };
  },
});
