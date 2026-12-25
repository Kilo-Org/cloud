import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const BODY_READER_METHODS = new Set(['json', 'text', 'arrayBuffer', 'bytes', 'blob', 'formData']);
const RECEIVER_NAMES = new Set(['req', 'request', 'res', 'response']);
const MEMBER_RECEIVER_NAMES = new Set(['req', 'request', 'res', 'response', 'raw']);
const CLONE_METHOD = 'clone';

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

function isRequestResponseIdentifier(name: string): boolean {
  const lower = name.toLowerCase();
  if (RECEIVER_NAMES.has(lower)) return true;
  return name.length > 3 && /(?:Request|Response|Req|Res)$/.test(name);
}

function isRequestOrResponseConstructor(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') {
    return target.name === 'Request' || target.name === 'Response';
  }
  return (
    target.type === 'MemberExpression' &&
    (memberPropertyName(target) === 'Request' || memberPropertyName(target) === 'Response')
  );
}

function isRequestOrResponseReceiver(expression: ESTree.Expression, seen: Set<object>): boolean {
  const target = unwrap(expression);
  if (seen.has(target)) return false;
  seen.add(target);
  switch (target.type) {
    case 'Identifier':
      return isRequestResponseIdentifier(target.name);
    case 'NewExpression':
      return isRequestOrResponseConstructor(target.callee);
    case 'AwaitExpression':
      return isRequestOrResponseReceiver(target.argument, seen);
    case 'MemberExpression': {
      const property = memberPropertyName(target);
      if (property !== null && MEMBER_RECEIVER_NAMES.has(property.toLowerCase())) return true;
      return false;
    }
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (callee.type === 'Identifier') {
        return callee.name === 'fetch';
      }
      if (callee.type !== 'MemberExpression') return false;
      const property = memberPropertyName(callee);
      if (property === CLONE_METHOD) {
        return isRequestOrResponseReceiver(callee.object as ESTree.Expression, seen);
      }
      if (property === 'fetch') {
        return isRequestOrResponseReceiver(callee.object as ESTree.Expression, seen);
      }
      return false;
    }
    default:
      return false;
  }
}

function isBodyReaderMethod(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type !== 'MemberExpression') return false;
  const property = memberPropertyName(target);
  return property !== null && BODY_READER_METHODS.has(property);
}

/**
 * Require stream services to read request and response bodies through bounded
 * helpers instead of unbounded Fetch/Hono body reader calls.
 */
export const requireBoundedBodyReadRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow unbounded request and response body reader calls in services; use a bounded reader helper instead.',
    },
    messages: {
      requireBoundedBodyRead:
        'Reading a request or response body with an unbounded reader can exhaust memory. Read the body stream with a bounded helper such as readBoundedBody(), readBoundedRequestBodyBytes(), consumeBoundedRequestBodyBytes(), readBoundedStream(), or readJson().',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isBodyReaderMethod(node.callee)) return;
        const callee = unwrap(node.callee) as ESTree.MemberExpression;
        if (!isRequestOrResponseReceiver(callee.object as ESTree.Expression, new Set())) return;
        context.report({ node, messageId: 'requireBoundedBodyRead' });
      },
    };
  },
});
