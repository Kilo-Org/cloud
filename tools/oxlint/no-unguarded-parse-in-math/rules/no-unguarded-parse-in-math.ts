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

function isGlobalName(node: ESTree.Expression, name: string): boolean {
  const target = unwrap(node);
  if (target.type === 'Identifier') {
    return target.name === name;
  }
  if (target.type !== 'MemberExpression') {
    return false;
  }
  if (memberPropertyName(target) !== name) {
    return false;
  }
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function isMathObject(node: ESTree.Expression): boolean {
  return isGlobalName(node, 'Math');
}

function isMathClampCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type !== 'MemberExpression') {
    return false;
  }
  const name = memberPropertyName(target);
  return (name === 'max' || name === 'min') && isMathObject(target.object as ESTree.Expression);
}

function isParseFunction(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return target.name === 'parseInt' || target.name === 'parseFloat';
  }
  if (target.type !== 'MemberExpression') {
    return false;
  }
  const name = memberPropertyName(target);
  if (name !== 'parseInt' && name !== 'parseFloat') {
    return false;
  }
  const object = target.object as ESTree.Expression;
  if (isGlobalName(object, 'globalThis')) {
    return true;
  }
  const objectTarget = unwrap(object);
  if (objectTarget.type === 'Identifier') {
    return objectTarget.name === 'Number';
  }
  return objectTarget.type === 'MemberExpression' && isGlobalName(objectTarget, 'Number');
}

function isParseCall(node: ESTree.Expression): node is ESTree.CallExpression {
  const target = unwrap(node);
  return target.type === 'CallExpression' && isParseFunction(target.callee);
}

/**
 * Returns the parseInt/parseFloat call that reaches a Math.max/Math.min argument
 * without a NaN guard. For logical OR (`||`), NaN is falsy so parse calls on the
 * left are guarded by the fallback; the right operand is still inspected because
 * it becomes the result when the left is falsy. Nullish coalescing (`??`) does
 * not catch NaN, so both operands are traversed.
 */
function findUnguardedParse(expression: ESTree.Expression): ESTree.CallExpression | null {
  const target = unwrap(expression);
  if (isParseCall(target)) {
    return target;
  }
  if (target.type === 'LogicalExpression') {
    if (target.operator === '||') {
      return findUnguardedParse(target.right as ESTree.Expression);
    }
    if (target.operator === '??') {
      return (
        findUnguardedParse(target.left as ESTree.Expression) ??
        findUnguardedParse(target.right as ESTree.Expression)
      );
    }
  }
  return null;
}

/**
 * Reject parseInt/parseFloat calls passed directly to Math.max/Math.min without
 * a NaN guard, because invalid inputs silently produce NaN through clamping.
 */
export const noUnguardedParseInMathRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow unguarded parseInt/parseFloat arguments passed to Math.max or Math.min so NaN cannot silently propagate through clamping.',
    },
    messages: {
      noUnguardedParseInMath:
        'Guard parseInt/parseFloat with a NaN-safe fallback (for example `|| fallback` or a Number.isFinite check) before passing it to Math.max/Math.min; `??` does not catch NaN.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isMathClampCallee(node.callee)) return;
        for (const argument of node.arguments) {
          if (argument.type === 'SpreadElement') continue;
          const unguarded = findUnguardedParse(argument);
          if (unguarded !== null) {
            context.report({ node: unguarded, messageId: 'noUnguardedParseInMath' });
          }
        }
      },
    };
  },
});
