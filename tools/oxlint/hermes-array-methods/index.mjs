// Hermes does not implement the ES2023 change-array-by-copy methods, so a
// call to any of them throws at runtime on device. Ban static member calls;
// copy-then-mutate code (`[...values].reverse()`) is the supported spelling.
const UNSUPPORTED_METHODS = new Set(['toReversed', 'toSorted', 'toSpliced', 'with']);

function staticMemberName(member) {
  if (!member.computed && member.property.type === 'Identifier') {
    return member.property.name;
  }
  if (
    member.computed &&
    member.property.type === 'Literal' &&
    typeof member.property.value === 'string'
  ) {
    return member.property.value;
  }
  return null;
}

const rule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow ES2023 array copy methods that Hermes does not implement.' },
    messages: {
      unsupported:
        'Hermes does not implement Array.prototype.{{name}}. Copy the array and use `reverse()`, `sort()`, `splice()` or assign by index instead.',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee =
          node.callee.type === 'ChainExpression' ? node.callee.expression : node.callee;
        if (callee.type !== 'MemberExpression') return;
        const name = staticMemberName(callee);
        if (name === null || !UNSUPPORTED_METHODS.has(name)) return;
        context.report({ node: callee.property, messageId: 'unsupported', data: { name } });
      },
    };
  },
};

export default {
  meta: { name: 'hermes-array-methods' },
  rules: { 'no-hermes-array-methods': rule },
};
