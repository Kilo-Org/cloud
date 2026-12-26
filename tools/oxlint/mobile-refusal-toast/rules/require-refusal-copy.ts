import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const TOAST_RECEIVERS = new Set(['toast', 'announcingToast']);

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
        current = (current as { readonly expression: ESTree.Expression }).expression;
        continue;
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

function propertyKeyName(property: ESTree.Property): string | null {
  if (!property.computed && property.key.type === 'Identifier') {
    return property.key.name;
  }
  return property.key.type === 'Literal' && typeof property.key.value === 'string'
    ? property.key.value
    : null;
}

function isToastErrorCall(node: ESTree.CallExpression): boolean {
  const callee = unwrapExpression(node.callee);
  if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'error') {
    return false;
  }
  const receiver = unwrapExpression(callee.object as ESTree.Expression);
  return receiver.type === 'Identifier' && TOAST_RECEIVERS.has(receiver.name);
}

function isFunctionNode(
  node: ESTree.Node
): node is ESTree.ArrowFunctionExpression | ESTree.FunctionExpression | ESTree.FunctionDeclaration {
  return (
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'FunctionExpression' ||
    node.type === 'FunctionDeclaration'
  );
}

function isOnErrorPropertyCallback(
  node: ESTree.ArrowFunctionExpression | ESTree.FunctionExpression | ESTree.FunctionDeclaration
): boolean {
  const parent = node.parent;
  if (parent == null || parent.type !== 'Property' || parent.value !== node) {
    return false;
  }
  return propertyKeyName(parent) === 'onError';
}

function enclosingOnErrorParam(node: ESTree.Node): string | null {
  let current: ESTree.Node | undefined = node.parent;
  while (current != null) {
    if (isFunctionNode(current) && isOnErrorPropertyCallback(current)) {
      const [first] = current.params;
      return first !== undefined && first.type === 'Identifier' ? first.name : null;
    }
    current = current.parent;
  }
  return null;
}

function findRawMessageRead(expression: ESTree.Expression, paramName: string): ESTree.Node | null {
  const target = unwrapExpression(expression);
  switch (target.type) {
    case 'MemberExpression': {
      if (memberPropertyName(target) !== 'message') {
        return null;
      }
      const receiver = unwrapExpression(target.object as ESTree.Expression);
      return receiver.type === 'Identifier' && receiver.name === paramName ? target : null;
    }
    case 'ConditionalExpression':
      return (
        findRawMessageRead(target.test, paramName) ??
        findRawMessageRead(target.consequent, paramName) ??
        findRawMessageRead(target.alternate, paramName)
      );
    case 'LogicalExpression':
      return (
        findRawMessageRead(target.left, paramName) ?? findRawMessageRead(target.right, paramName)
      );
    case 'TemplateLiteral': {
      for (const expression of target.expressions) {
        const found = findRawMessageRead(expression, paramName);
        if (found !== null) {
          return found;
        }
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * Require mobile mutation `onError` handlers to surface failure copy through
 * the shared refusal helpers (or localized strings) instead of toasting the raw
 * server `error.message`.
 */
export const requireRefusalCopyRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow toasting the raw error.message of an enclosing onError callback parameter; route failures through the shared refusal copy helpers.',
    },
    messages: {
      requireRefusalCopy:
        'Do not toast the raw `{{param}}.message` in an onError handler; map the failure through knownServerErrorMessage(), organizationErrorMessage(), or localized copy.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isToastErrorCall(node)) {
          return;
        }
        const argument = node.arguments[0];
        if (argument === undefined || argument.type === 'SpreadElement') {
          return;
        }
        const paramName = enclosingOnErrorParam(node);
        if (paramName === null) {
          return;
        }
        const rawRead = findRawMessageRead(argument as ESTree.Expression, paramName);
        if (rawRead === null) {
          return;
        }
        context.report({
          node: rawRead,
          messageId: 'requireRefusalCopy',
          data: { param: paramName },
        });
      },
    };
  },
});
