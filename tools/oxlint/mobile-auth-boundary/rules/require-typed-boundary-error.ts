import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const BUILTIN_PARSERS = new Set(['Date', 'JSON', 'URL']);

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

function isFunctionNode(node: ESTree.Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function isSchemaName(name: string): boolean {
  return name.endsWith('Schema') || name.endsWith('schema');
}

function schemaRootName(expression: ESTree.Expression): string | null {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return target.name;
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    if (property !== null && isSchemaName(property)) {
      return property;
    }
    return schemaRootName(target.object as ESTree.Expression);
  }
  if (target.type === 'CallExpression') {
    return schemaRootName(target.callee);
  }
  return null;
}

function isBuiltinParserObject(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return BUILTIN_PARSERS.has(target.name);
  }
  if (target.type !== 'MemberExpression') {
    return false;
  }
  const property = memberPropertyName(target);
  if (property === null || !BUILTIN_PARSERS.has(property)) {
    return false;
  }
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function isSchemaParseCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type !== 'MemberExpression' || memberPropertyName(target) !== 'parse') {
    return false;
  }
  const object = target.object as ESTree.Expression;
  if (isBuiltinParserObject(object)) {
    return false;
  }
  const name = schemaRootName(object);
  return name !== null && (isSchemaName(name) || name === 'z');
}

function isAtobCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') {
    return target.name === 'atob';
  }
  if (target.type !== 'MemberExpression' || memberPropertyName(target) !== 'atob') {
    return false;
  }
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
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

/**
 * Require mobile auth boundary modules to turn malformed wire responses into
 * typed boundary errors instead of leaking raw schema parse and base64 decode
 * exceptions.
 */
export const requireTypedBoundaryErrorRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow throwing schema parse() calls and unguarded atob() calls in mobile auth boundary modules; use safeParse() and try/catch with a typed boundary error.',
    },
    messages: {
      throwingSchemaParse:
        'Use safeParse() on this schema and throw a typed boundary error when it fails instead of calling parse().',
      unguardedAtob:
        'Decode base64 inside a try/catch block in this function and throw a typed boundary error when atob() fails.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (isSchemaParseCallee(node.callee)) {
          context.report({ node, messageId: 'throwingSchemaParse' });
          return;
        }
        if (isAtobCallee(node.callee) && !isGuardedByTryCatch(node)) {
          context.report({ node, messageId: 'unguardedAtob' });
        }
      },
    };
  },
});
