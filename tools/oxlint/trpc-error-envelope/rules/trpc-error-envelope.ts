import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const ERROR_ENVELOPE_FIELDS = new Set([
  'code',
  'httpStatus',
  'message',
  'upstreamCode',
  'zodError',
  'billingFailure',
  'accountBlocked',
  'accountBlockedReason',
]);

const ERROR_ROOT_NAMES = new Set(['error', 'err']);

const COMPARISON_OPERATORS = new Set(['===', '!==', '==', '!=']);

type EnvelopeKind = 'direct' | 'shaped';
type EnvelopeAccess = {
  readonly kind: EnvelopeKind;
  readonly field: string;
  readonly node: ESTree.MemberExpression;
};

type AnyNode = {
  readonly type: string;
  readonly [key: string]: unknown;
};

function isNode(value: unknown): value is AnyNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { readonly type: unknown }).type === 'string'
  );
}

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

function isErrorEnvelopeRoot(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return ERROR_ROOT_NAMES.has(target.name);
  }
  if (target.type === 'MemberExpression') {
    return memberPropertyName(target) === 'error';
  }
  return false;
}

/**
 * Match `error.data.<field>`, `err.shape.data.<field>`, `query.error?.data.<field>`,
 * etc. Optional chaining and assertions are transparent.
 */
function readEnvelopeAccess(member: ESTree.MemberExpression): EnvelopeAccess | null {
  const field = memberPropertyName(member);
  if (field === null || !ERROR_ENVELOPE_FIELDS.has(field)) return null;

  const dataMember = unwrap(member.object as ESTree.Expression);
  if (dataMember.type !== 'MemberExpression' || memberPropertyName(dataMember) !== 'data') {
    return null;
  }

  const envelope = unwrap(dataMember.object as ESTree.Expression);
  if (envelope.type === 'MemberExpression' && memberPropertyName(envelope) === 'shape') {
    const root = unwrap(envelope.object as ESTree.Expression);
    return isErrorEnvelopeRoot(root) ? { kind: 'shaped', field, node: member } : null;
  }
  if (isErrorEnvelopeRoot(envelope)) {
    return { kind: 'direct', field, node: member };
  }
  return null;
}

function containsShapedField(node: AnyNode, field: string): boolean {
  const stack: AnyNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    if (current.type === 'MemberExpression') {
      const access = readEnvelopeAccess(current as unknown as ESTree.MemberExpression);
      if (access?.kind === 'shaped' && access.field === field) return true;
    }
    for (const [key, value] of Object.entries(current)) {
      if (
        key === 'parent' ||
        key === 'loc' ||
        key === 'range' ||
        key === 'start' ||
        key === 'end'
      ) {
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isNode(item)) stack.push(item);
        }
      } else if (isNode(value)) {
        stack.push(value);
      }
    }
  }
  return false;
}

const TRANSPARENT_ANCESTOR_TYPES = new Set([
  'ChainExpression',
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSTypeAssertion',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
]);

function hasMatchingShapeFallback(access: EnvelopeAccess): boolean {
  let child: ESTree.Node = access.node;
  let current = access.node.parent as ESTree.Node | null;
  while (current != null) {
    if (TRANSPARENT_ANCESTOR_TYPES.has(current.type)) {
      child = current;
      current = current.parent as ESTree.Node | null;
      continue;
    }
    if (
      current.type === 'BinaryExpression' &&
      COMPARISON_OPERATORS.has(current.operator) &&
      (current.left === child || current.right === child)
    ) {
      child = current;
      current = current.parent as ESTree.Node | null;
      continue;
    }
    if (
      current.type === 'LogicalExpression' &&
      (current.operator === '??' || current.operator === '||') &&
      (current.left === child || current.right === child)
    ) {
      const sibling = current.left === child ? current.right : current.left;
      if (containsShapedField(sibling as unknown as AnyNode, access.field)) return true;
      child = current;
      current = current.parent as ESTree.Node | null;
      continue;
    }
    return false;
  }
  return false;
}

/**
 * Require web tRPC error reads that touch `error.data.<field>` to keep a
 * matching `shape.data.<field>` fallback in the enclosing `??` or `||`
 * expression, so server-shaped errors behave like client errors.
 */
export const requireShapeDataFallbackRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require a matching shape.data.<field> fallback beside direct tRPC error data reads in web code, or route the read through a shared helper.',
    },
    messages: {
      missingShapeDataFallback:
        'tRPC error field `{{field}}` is read only from `data`; add a matching `shape.data.{{field}}` fallback in the enclosing `??` or `||` expression, or use a shared helper.',
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node) {
        const access = readEnvelopeAccess(node);
        if (access === null || access.kind !== 'direct') return;
        if (hasMatchingShapeFallback(access)) return;
        context.report({
          node: access.node,
          messageId: 'missingShapeDataFallback',
          data: { field: access.field },
        });
      },
    };
  },
});

/**
 * Require mobile tRPC error envelope reads to use the shared dual-envelope
 * helpers instead of reading `data` or `shape.data` directly.
 */
export const requireSharedHelperRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow direct reads of tRPC error data and shape.data envelopes in mobile code; use readTrpcErrorField, readTrpcErrorEnvelopeData, or readTrpcErrorEnvelopeField.',
    },
    messages: {
      directEnvelopeRead:
        'Read tRPC error field `{{field}}` through readTrpcErrorField, readTrpcErrorEnvelopeData, or readTrpcErrorEnvelopeField instead of accessing `{{envelope}}.{{field}}` directly.',
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node) {
        const access = readEnvelopeAccess(node);
        if (access === null) return;
        context.report({
          node: access.node,
          messageId: 'directEnvelopeRead',
          data: {
            field: access.field,
            envelope: access.kind === 'shaped' ? 'shape.data' : 'data',
          },
        });
      },
    };
  },
});
