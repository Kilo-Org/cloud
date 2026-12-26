import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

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

function isStreamLikeName(name: string): boolean {
  return (
    name === 'body' ||
    name === 'stream' ||
    name === 'reader' ||
    name.endsWith('Body') ||
    name.endsWith('Stream') ||
    name.endsWith('Reader')
  );
}

function isGetReaderCall(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee);
  if (callee.type === 'Identifier') return callee.name === 'getReader';
  if (callee.type !== 'MemberExpression') return false;
  return memberPropertyName(callee) === 'getReader';
}

function isStreamLikeReceiver(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') return isStreamLikeName(target.name);
  if (target.type === 'MemberExpression') {
    const name = memberPropertyName(target);
    return name !== null && isStreamLikeName(name);
  }
  return isGetReaderCall(target);
}

function isStreamCancelCall(call: ESTree.CallExpression): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== 'cancel') return false;
  return isStreamLikeReceiver(callee.object as ESTree.Expression);
}

function enclosingCallForMember(member: ESTree.MemberExpression): ESTree.CallExpression | null {
  const wrapped = wrapTransparentAncestors(member);
  const parent = wrapped.parent;
  if (parent == null || parent.type !== 'CallExpression') return null;
  return parent.callee === wrapped ? parent : null;
}

type CancelAnalysis = {
  readonly awaited: boolean;
  readonly guarded: boolean;
  readonly awaitNode: ESTree.Node | null;
};

function analyzeCancelCall(node: ESTree.CallExpression): CancelAnalysis {
  let current: ESTree.Node = node;
  let guarded = false;
  for (;;) {
    const wrapped = wrapTransparentAncestors(current);
    const parent = wrapped.parent;
    if (parent == null) return { awaited: false, guarded, awaitNode: null };

    if (parent.type === 'AwaitExpression') {
      return { awaited: true, guarded, awaitNode: parent };
    }

    if (parent.type !== 'MemberExpression') return { awaited: false, guarded, awaitNode: null };
    if (unwrap(parent.object as ESTree.Expression) !== current) {
      return { awaited: false, guarded, awaitNode: null };
    }

    const method = memberPropertyName(parent);
    if (method !== 'then' && method !== 'catch' && method !== 'finally') {
      return { awaited: false, guarded, awaitNode: null };
    }

    const call = enclosingCallForMember(parent);
    if (call === null) return { awaited: false, guarded, awaitNode: null };

    if (method === 'catch' && hasDefinedHandler(call.arguments[0])) guarded = true;
    if (method === 'then' && hasDefinedHandler(call.arguments[1])) guarded = true;
    current = call;
  }
}

/**
 * Require awaited stream, reader, and response body cancel() calls to handle
 * promise rejection with a defined rejection handler or a try/catch block in
 * the same function.
 */
export const requireRejectionHandlingRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require awaited stream, reader, and response body cancel() calls to handle promise rejections via .catch(...), .then(onFulfilled, onRejected), or await inside try { ... } catch.',
    },
    messages: {
      requireRejectionHandling:
        'Handle awaited stream cancellation rejection with .catch(...), .then(onFulfilled, onRejected), or await inside try { ... } catch.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isStreamCancelCall(node)) return;
        const { awaited, guarded, awaitNode } = analyzeCancelCall(node);
        if (!awaited || guarded) return;
        if (awaitNode !== null && isAwaitedInTryCatch(awaitNode)) return;
        context.report({ node, messageId: 'requireRejectionHandling' });
      },
    };
  },
});
