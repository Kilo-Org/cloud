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
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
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

function isNavigatorReference(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') return target.name === 'navigator';
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'navigator') return false;
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && (object.name === 'window' || object.name === 'globalThis');
}

function isClipboardWriteTextCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'writeText') return false;
  const clipboard = unwrap(target.object as ESTree.Expression);
  if (clipboard.type !== 'MemberExpression') return false;
  if (memberPropertyName(clipboard) !== 'clipboard') return false;
  return isNavigatorReference(clipboard.object as ESTree.Expression);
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

function enclosingCallForMember(member: ESTree.MemberExpression): ESTree.CallExpression | null {
  const wrapped = wrapTransparentAncestors(member);
  const parent = wrapped.parent;
  if (parent == null || parent.type !== 'CallExpression') return null;
  return parent.callee === wrapped ? parent : null;
}

function isHandledClipboardWrite(node: ESTree.CallExpression): boolean {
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
 * Require navigator.clipboard.writeText calls to handle promise rejection with
 * a rejection handler or an await inside a try/catch block.
 */
export const requireRejectionHandlingRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require navigator.clipboard.writeText calls to handle promise rejections via .catch(...), .then(onFulfilled, onRejected), or await inside try { ... } catch.',
    },
    messages: {
      requireRejectionHandling:
        'Handle navigator.clipboard.writeText promise rejection with .catch(...), .then(onFulfilled, onRejected), or await inside try { ... } catch.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isClipboardWriteTextCallee(node.callee)) return;
        if (isHandledClipboardWrite(node)) return;
        context.report({ node, messageId: 'requireRejectionHandling' });
      },
    };
  },
});
