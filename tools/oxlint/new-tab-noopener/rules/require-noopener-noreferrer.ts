import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const DISABLED_FEATURE_VALUES = new Set(['0', 'no', 'false']);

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

function staticStringValue(expression: ESTree.Expression): string | null {
  const target = unwrap(expression);
  if (target.type === 'Literal') {
    return typeof target.value === 'string' ? target.value : null;
  }
  if (
    target.type === 'TemplateLiteral' &&
    target.expressions.length === 0 &&
    target.quasis.length === 1
  ) {
    const cooked = target.quasis[0]?.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
}

function staticArgumentString(
  argument: ESTree.Expression | ESTree.SpreadElement | undefined
): string | null {
  if (argument === undefined || argument.type === 'SpreadElement') return null;
  return staticStringValue(argument);
}

function staticJsxAttributeString(attribute: ESTree.JSXAttribute): string | null {
  const value = attribute.value;
  if (value === null) return null;
  if (value.type === 'Literal') {
    return typeof value.value === 'string' ? value.value : null;
  }
  if (value.type === 'JSXExpressionContainer') {
    if (value.expression.type === 'JSXEmptyExpression') return null;
    return staticStringValue(value.expression);
  }
  return null;
}

function propName(attribute: ESTree.JSXAttribute): string | null {
  return attribute.name.type === 'JSXIdentifier' ? attribute.name.name : null;
}

function findAttribute(node: ESTree.JSXOpeningElement, name: string): ESTree.JSXAttribute | null {
  for (const attribute of node.attributes) {
    if (attribute.type !== 'JSXAttribute') continue;
    if (propName(attribute)?.toLowerCase() === name) return attribute;
  }
  return null;
}

function relHasToken(rel: string, token: string): boolean {
  return rel
    .toLowerCase()
    .split(/\s+/)
    .some(part => part === token);
}

function featureEnabled(features: string, feature: string): boolean {
  let enabled = false;
  for (const rawToken of features.split(',')) {
    const token = rawToken.trim().toLowerCase();
    if (token.length === 0) continue;
    const equalsIndex = token.indexOf('=');
    const name = (equalsIndex === -1 ? token : token.slice(0, equalsIndex)).trim();
    if (name !== feature) continue;
    if (equalsIndex === -1) {
      enabled = true;
      continue;
    }
    const value = token.slice(equalsIndex + 1).trim();
    enabled = value.length > 0 && !DISABLED_FEATURE_VALUES.has(value);
  }
  return enabled;
}

function isGlobalWindowReference(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return target.name === 'window' || target.name === 'globalThis';
  }
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'window') return false;
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function isWindowOpenCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'open') return false;
  return isGlobalWindowReference(target.object as ESTree.Expression);
}

/**
 * Require new-tab links and window.open calls to keep noopener and noreferrer
 * so the opened page cannot reach window.opener or the referrer.
 */
export const requireNoopenerNoreferrerRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require new-tab links (target="_blank") and window.open(..., "_blank", ...) calls to include both noopener and noreferrer.',
    },
    messages: {
      missingLinkRel:
        'New-tab links (target="_blank") must set rel="noopener noreferrer" so the opened page cannot access window.opener or the referrer.',
      missingWindowFeatures:
        'window.open(..., "_blank", ...) must enable both noopener and noreferrer in its features argument.',
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== 'JSXIdentifier') return;
        if (node.name.name !== 'a' && node.name.name !== 'Link') return;
        const target = findAttribute(node, 'target');
        if (target === null) return;
        const targetValue = staticJsxAttributeString(target);
        if (targetValue === null || targetValue.toLowerCase() !== '_blank') return;
        const rel = findAttribute(node, 'rel');
        const relValue = rel === null ? null : staticJsxAttributeString(rel);
        if (
          relValue !== null &&
          relHasToken(relValue, 'noopener') &&
          relHasToken(relValue, 'noreferrer')
        ) {
          return;
        }
        context.report({ node, messageId: 'missingLinkRel' });
      },
      CallExpression(node) {
        if (!isWindowOpenCallee(node.callee)) return;
        const target = staticArgumentString(node.arguments[1]);
        // Omitting the target (or passing an empty string) defaults to "_blank".
        // Only skip when the target is statically known to be a different name.
        if (target !== null && target !== '' && target.toLowerCase() !== '_blank') return;
        const features = staticArgumentString(node.arguments[2]);
        if (
          features !== null &&
          featureEnabled(features, 'noopener') &&
          featureEnabled(features, 'noreferrer')
        ) {
          return;
        }
        context.report({ node, messageId: 'missingWindowFeatures' });
      },
    };
  },
});
