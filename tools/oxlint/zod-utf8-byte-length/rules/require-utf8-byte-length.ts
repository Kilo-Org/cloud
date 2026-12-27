import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const BYTE_BUDGET_IDENTIFIER = /(?:^BYTES?$|_BYTES?$|Bytes$)/;
const UTF8_REFINE_METHODS = new Set(['refine', 'superRefine']);
const UTF8_CHECK_NAME = /utf8|byteLength|byte_length/i;

type ChainAnalysis = {
  readonly isZodString: boolean;
  readonly hasUtf8Check: boolean;
};

const NOT_STRING_SCHEMA: ChainAnalysis = { isZodString: false, hasUtf8Check: false };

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

function transparentExpression(node: ESTree.Node): ESTree.Expression | null {
  switch (node.type) {
    case 'ParenthesizedExpression':
    case 'ChainExpression':
      return node.expression;
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      return (node as { readonly expression: ESTree.Expression }).expression;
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

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  if (member.property.type === 'Literal' && typeof member.property.value === 'string') {
    return member.property.value;
  }
  if (
    member.property.type === 'TemplateLiteral' &&
    member.property.expressions.length === 0 &&
    member.property.quasis.length === 1
  ) {
    const quasi = member.property.quasis[0];
    if (quasi === undefined) return null;
    const cooked = quasi.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
}

function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function isZodImport(variable: Variable): boolean {
  return variable.defs.some(definition => {
    if (definition.type !== 'ImportBinding' || definition.parent?.type !== 'ImportDeclaration') {
      return false;
    }
    const source = definition.parent.source.value;
    if (typeof source !== 'string' || (source !== 'zod' && !source.startsWith('zod/'))) {
      return false;
    }
    const node = definition.node;
    if (node.type === 'ImportNamespaceSpecifier' || node.type === 'ImportDefaultSpecifier') {
      return true;
    }
    if (node.type !== 'ImportSpecifier') return false;
    const imported = node.imported;
    const name = imported.type === 'Identifier' ? imported.name : imported.value;
    return name === 'z';
  });
}

function isZodNamespace(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier') return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable !== null && variable.defs.length > 0) return isZodImport(variable);
  return target.name === 'z' || target.name === 'zod';
}

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { readonly type: unknown }).type === 'string'
  );
}

function callableName(callee: ESTree.Expression): string | null {
  const target = unwrap(callee);
  if (target.type === 'Identifier') return target.name;
  if (target.type === 'MemberExpression') return memberPropertyName(target);
  return null;
}

function isTextEncoderInstance(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'NewExpression') {
    return callableName(target.callee) === 'TextEncoder';
  }
  if (target.type !== 'Identifier') return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null) return false;
  return variable.defs.some(definition => {
    if (definition.type !== 'Variable' || definition.node.type !== 'VariableDeclarator') {
      return false;
    }
    const init = definition.node.init;
    if (init === null) return false;
    const value = unwrap(init);
    return value.type === 'NewExpression' && callableName(value.callee) === 'TextEncoder';
  });
}

function isUtf8BufferFromCall(call: ESTree.CallExpression): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== 'from') return false;
  const receiver = unwrap(callee.object as ESTree.Expression);
  if (receiver.type !== 'Identifier' || receiver.name !== 'Buffer') return false;
  const source = call.arguments[0];
  if (source === undefined || source.type === 'SpreadElement') return false;
  const encoding = call.arguments[1];
  if (encoding === undefined) return true;
  if (encoding.type === 'SpreadElement') return false;
  const value = unwrap(encoding);
  if (value.type !== 'Literal' || typeof value.value !== 'string') return false;
  const normalized = value.value.toLowerCase();
  return normalized === 'utf8' || normalized === 'utf-8';
}

function isUtf8EncodedLengthAccess(
  sourceCode: SourceCode,
  member: ESTree.MemberExpression
): boolean {
  if (memberPropertyName(member) !== 'length') return false;
  if (member.object.type === 'Super') return false;
  const object = unwrap(member.object as ESTree.Expression);
  if (object.type !== 'CallExpression') return false;
  const callee = unwrap(object.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) === 'encode') {
    if (callee.object.type === 'Super') return false;
    return isTextEncoderInstance(sourceCode, callee.object as ESTree.Expression);
  }
  return isUtf8BufferFromCall(object);
}

function expressionContainsUtf8Check(sourceCode: SourceCode, node: unknown): boolean {
  if (!isNode(node)) return false;

  if (node.type === 'MemberExpression') {
    if (memberPropertyName(node) === 'byteLength') return true;
    if (isUtf8EncodedLengthAccess(sourceCode, node)) return true;
  }

  if (node.type === 'CallExpression' || node.type === 'NewExpression') {
    const name = callableName(node.callee);
    if (name !== null && UTF8_CHECK_NAME.test(name)) return true;
  }

  const visitorKeys = sourceCode.visitorKeys;
  const keys = visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    if (key === 'parent') continue;
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item) && expressionContainsUtf8Check(sourceCode, item)) return true;
      }
    } else if (isNode(child) && expressionContainsUtf8Check(sourceCode, child)) {
      return true;
    }
  }
  return false;
}

function argumentsContainUtf8Check(call: ESTree.CallExpression, sourceCode: SourceCode): boolean {
  const predicate = call.arguments[0];
  if (predicate === undefined || predicate.type === 'SpreadElement') return false;
  return expressionContainsUtf8Check(sourceCode, predicate);
}

function analyzeSchemaChain(sourceCode: SourceCode, expression: ESTree.Expression): ChainAnalysis {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return NOT_STRING_SCHEMA;

  const callee = unwrap(target.callee);
  if (callee.type !== 'MemberExpression') return NOT_STRING_SCHEMA;

  const method = memberPropertyName(callee);
  if (method === null) return NOT_STRING_SCHEMA;

  const receiver = callee.object as ESTree.Expression;
  if (method === 'string') {
    return {
      isZodString: isZodNamespace(sourceCode, receiver),
      hasUtf8Check: false,
    };
  }

  const inner = analyzeSchemaChain(sourceCode, receiver);
  if (!inner.isZodString) return NOT_STRING_SCHEMA;
  if (inner.hasUtf8Check) return inner;

  if (UTF8_REFINE_METHODS.has(method) && argumentsContainUtf8Check(target, sourceCode)) {
    return { isZodString: true, hasUtf8Check: true };
  }
  return { isZodString: true, hasUtf8Check: false };
}

function enclosingCallForMember(member: ESTree.MemberExpression): ESTree.CallExpression | null {
  const wrapped = wrapTransparentAncestors(member);
  const parent = wrapped.parent;
  if (parent == null || parent.type !== 'CallExpression') return null;
  return parent.callee === wrapped ? parent : null;
}

function hasUtf8CheckAfterCall(sourceCode: SourceCode, node: ESTree.CallExpression): boolean {
  let current: ESTree.Node = node;
  for (;;) {
    const wrapped = wrapTransparentAncestors(current);
    const parent = wrapped.parent;
    if (parent == null || parent.type !== 'MemberExpression') return false;
    if (unwrap(parent.object as ESTree.Expression) !== current) return false;

    const method = memberPropertyName(parent);
    const call = enclosingCallForMember(parent);
    if (call === null) return false;

    if (
      method !== null &&
      UTF8_REFINE_METHODS.has(method) &&
      argumentsContainUtf8Check(call, sourceCode)
    ) {
      return true;
    }
    current = call;
  }
}

function isByteBudgetMaxCall(sourceCode: SourceCode, node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== 'max') return false;

  const argument = node.arguments[0];
  if (argument === undefined || argument.type === 'SpreadElement') return false;
  const budget = unwrap(argument);
  if (budget.type !== 'Identifier' || !BYTE_BUDGET_IDENTIFIER.test(budget.name)) return false;

  const chain = analyzeSchemaChain(sourceCode, callee.object as ESTree.Expression);
  if (!chain.isZodString) return false;
  return !chain.hasUtf8Check && !hasUtf8CheckAfterCall(sourceCode, node);
}

/**
 * Require Zod string schemas calling `.max()` with a byte-budget constant to
 * also validate UTF-8 byte length with `.refine()` or `.superRefine()` on the
 * same chain. `.max()` counts UTF-16 code units, so multibyte text can exceed
 * the stated byte budget without the extra check.
 */
export const requireUtf8ByteLengthRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require byte-bounded Zod string schemas to validate UTF-8 byte length with .refine() or .superRefine() so multibyte text cannot exceed the byte budget through .max().',
    },
    messages: {
      requireUtf8ByteLength:
        'Byte-bounded Zod string schema calls .max() with a byte budget but does not validate UTF-8 byte length. Add a .refine() or .superRefine() check such as new TextEncoder().encode(value).byteLength <= limit or Buffer.byteLength(value) <= limit.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isByteBudgetMaxCall(context.sourceCode, node)) return;
        const callee = unwrap(node.callee) as ESTree.MemberExpression;
        context.report({
          node: callee.property as ESTree.Node,
          messageId: 'requireUtf8ByteLength',
        });
      },
    };
  },
});
