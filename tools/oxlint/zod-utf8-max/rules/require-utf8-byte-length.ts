import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const BYTE_BUDGET_NAME = /(?:_BYTES|Bytes)$/;
const UTF8_BYTE_LENGTH_HELPER_NAME = /(?:utf_?8.*(?:byte|len)|byte_?len(?:gth)?)/i;
const NON_STRING_RETURNING_METHODS = new Set([
  'array',
  'catch',
  'default',
  'function',
  'map',
  'nullable',
  'nullish',
  'object',
  'optional',
  'pipe',
  'prefault',
  'promise',
  'record',
  'set',
  'transform',
  'tuple',
  'union',
]);
const REFINEMENT_METHODS = new Set(['refine', 'superRefine']);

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

function hasAnalyzableLocalDefinition(variable: Variable): boolean {
  return variable.defs.some(
    definition => definition.type === 'Variable' && definition.node.type === 'VariableDeclarator'
  );
}

function variableInitializers(variable: Variable): ESTree.Expression[] {
  const initializers: ESTree.Expression[] = [];
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      initializers.push(definition.node.init);
    }
  }
  return initializers;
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

function isZodCoerceNamespace(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'coerce') return false;
  return isZodNamespace(sourceCode, target.object as ESTree.Expression);
}

function isByteBudgetExpression(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') return BYTE_BUDGET_NAME.test(target.name);
  if (target.type !== 'MemberExpression') return false;
  const name = memberPropertyName(target);
  return name !== null && BYTE_BUDGET_NAME.test(name);
}

/**
 * Whether the expression is a Zod string schema chain. Chains that pass through
 * a method returning a non-string schema (for example `.array()`) are rejected
 * so their own `.max()` bounds are not mistaken for string byte budgets.
 */
function isZodStringChain(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable> = new Set()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || !hasAnalyzableLocalDefinition(variable)) return false;
    if (seen.has(variable)) return false;
    seen.add(variable);
    const initializers = variableInitializers(variable);
    return (
      initializers.length > 0 &&
      initializers.every(initializer => isZodStringChain(sourceCode, initializer, new Set(seen)))
    );
  }
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee);
  if (callee.type !== 'MemberExpression') return false;
  const method = memberPropertyName(callee);
  if (method === null) return false;
  const receiver = callee.object as ESTree.Expression;

  if (method === 'string') {
    return isZodNamespace(sourceCode, receiver) || isZodCoerceNamespace(sourceCode, receiver);
  }
  if (NON_STRING_RETURNING_METHODS.has(method)) return false;
  return isZodStringChain(sourceCode, receiver, new Set(seen));
}

function isAstNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { readonly type?: unknown }).type === 'string'
  );
}

function expressionHasUtf8ByteLengthCheck(root: ESTree.Node): boolean {
  const stack: ESTree.Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;

    if (node.type === 'Identifier') {
      if (node.name === 'TextEncoder' || UTF8_BYTE_LENGTH_HELPER_NAME.test(node.name)) {
        return true;
      }
    } else if (node.type === 'MemberExpression') {
      if (memberPropertyName(node) === 'byteLength') return true;
    } else if (node.type === 'CallExpression') {
      const callee = unwrap(node.callee);
      if (callee.type === 'MemberExpression') {
        const name = memberPropertyName(callee);
        if (name !== null && UTF8_BYTE_LENGTH_HELPER_NAME.test(name)) return true;
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === 'parent') continue;
      if (Array.isArray(value)) {
        for (const child of value) {
          if (isAstNode(child)) stack.push(child);
        }
      } else if (isAstNode(value)) {
        stack.push(value);
      }
    }
  }
  return false;
}

function callMethodName(call: ESTree.CallExpression): string | null {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return null;
  return memberPropertyName(callee);
}

function isRefinementWithUtf8ByteLengthCheck(call: ESTree.CallExpression): boolean {
  const method = callMethodName(call);
  if (method === null || !REFINEMENT_METHODS.has(method)) return false;
  return call.arguments.some(
    argument => argument.type !== 'SpreadElement' && expressionHasUtf8ByteLengthCheck(argument)
  );
}

/**
 * Whether the Zod string schema chain containing this `.max()` call validates
 * UTF-8 byte length with a `.refine()` or `.superRefine()` callback.
 */
function schemaChainHasUtf8ByteLengthRefinement(
  maxCall: ESTree.CallExpression,
  receiver: ESTree.Expression
): boolean {
  // Check refinements earlier in the same chain.
  let inner: ESTree.Expression = receiver;
  for (;;) {
    const target = unwrap(inner);
    if (target.type !== 'CallExpression') break;
    if (isRefinementWithUtf8ByteLengthCheck(target)) return true;
    const callee = unwrap(target.callee);
    if (callee.type !== 'MemberExpression') break;
    const method = memberPropertyName(callee);
    if (method === 'string') break;
    inner = callee.object as ESTree.Expression;
  }

  // Check refinements chained after this `.max()` call.
  let current: ESTree.Node = maxCall;
  for (;;) {
    const parent = current.parent;
    if (parent == null || parent.type !== 'MemberExpression' || parent.object !== current) break;
    const call = parent.parent;
    if (call == null || call.type !== 'CallExpression' || call.callee !== parent) break;
    if (isRefinementWithUtf8ByteLengthCheck(call)) return true;
    current = call;
  }
  return false;
}

/**
 * Require Zod string schemas bounded by a byte-budget constant (`*_BYTES` or
 * `*Bytes`) to also enforce the UTF-8 byte length with `.refine()` or
 * `.superRefine()` so multi-byte characters cannot exceed the byte limit.
 */
export const requireUtf8ByteLengthRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require Zod string schemas bounded by a byte-budget constant to validate UTF-8 byte length with .refine() or .superRefine().',
    },
    messages: {
      requireUtf8ByteLength:
        'Add .refine() or .superRefine() checking UTF-8 byte length so multi-byte strings cannot exceed the byte budget enforced by .max().',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const callee = unwrap(node.callee);
        if (callee.type !== 'MemberExpression') return;
        if (memberPropertyName(callee) !== 'max') return;
        const bound = node.arguments[0];
        if (bound === undefined || bound.type === 'SpreadElement') return;
        if (!isByteBudgetExpression(bound)) return;
        const receiver = callee.object as ESTree.Expression;
        if (!isZodStringChain(context.sourceCode, receiver)) return;
        if (schemaChainHasUtf8ByteLengthRefinement(node, receiver)) return;
        context.report({ node: callee.property, messageId: 'requireUtf8ByteLength' });
      },
    };
  },
});
