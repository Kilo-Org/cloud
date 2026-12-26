import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type VisitorKeys = Readonly<Record<string, readonly string[]>>;

type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

const CANONICAL_NON_RETRYABLE_CODES = [
  'BAD_REQUEST',
  'FORBIDDEN',
  'METHOD_NOT_SUPPORTED',
  'NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'UNAUTHORIZED',
] as const;

const CANONICAL_CODE_SET = new Set<string>(CANONICAL_NON_RETRYABLE_CODES);

const SHARED_HELPER_NAMES = new Set(['isRetryableQueryError', 'NON_RETRYABLE_QUERY_ERROR_CODES']);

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

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { type: unknown }).type === 'string'
  );
}

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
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
  const key = property.key as ESTree.Node;
  if (property.computed) {
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    return null;
  }
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function stringLiteralValue(expression: ESTree.Expression | null): string | null {
  if (expression === null) return null;
  const target = unwrap(expression);
  return target.type === 'Literal' && typeof target.value === 'string' ? target.value : null;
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

function localFunctionForIdentifier(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): FunctionNode | null {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null) return null;
  for (const definition of variable.defs) {
    if (definition.type === 'FunctionName' && isFunctionNode(definition.node)) {
      return definition.node;
    }
    if (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
      const init = definition.node.init;
      if (
        init !== null &&
        (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression')
      ) {
        return init;
      }
    }
  }
  return null;
}

function functionBody(root: FunctionNode): ESTree.Node {
  return root.body as ESTree.Node;
}

function walk(
  node: ESTree.Node | null | undefined,
  visitorKeys: VisitorKeys,
  visit: (node: ESTree.Node) => void
): void {
  if (node === null || node === undefined) return;
  visit(node);
  const keys = visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item)) walk(item, visitorKeys, visit);
      }
    } else if (isNode(child)) {
      walk(child, visitorKeys, visit);
    }
  }
}

function mentionsSharedHelper(node: ESTree.Node, visitorKeys: VisitorKeys): boolean {
  let found = false;
  walk(node, visitorKeys, current => {
    if (found) return;
    if (current.type === 'Identifier' && SHARED_HELPER_NAMES.has(current.name)) {
      found = true;
      return;
    }
    if (current.type === 'MemberExpression') {
      const name = memberPropertyName(current);
      if (name !== null && SHARED_HELPER_NAMES.has(name)) found = true;
    }
  });
  return found;
}

/** True for expressions reading a structured tRPC error code such as `error.data?.code`. */
function isErrorCodeAccess(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return target.name === 'code' || target.name.endsWith('Code');
  }
  if (target.type === 'MemberExpression') {
    const name = memberPropertyName(target);
    return name === 'code' || (name !== null && name.endsWith('Code'));
  }
  return false;
}

function referencesErrorCode(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (isErrorCodeAccess(target)) return true;
  if (target.type === 'LogicalExpression') {
    return (
      referencesErrorCode(target.left as ESTree.Expression) ||
      referencesErrorCode(target.right as ESTree.Expression)
    );
  }
  if (target.type === 'ConditionalExpression') {
    return (
      referencesErrorCode(target.test as ESTree.Expression) ||
      referencesErrorCode(target.consequent as ESTree.Expression) ||
      referencesErrorCode(target.alternate as ESTree.Expression)
    );
  }
  return false;
}

function collectStringsFromCodeCollection(
  expression: ESTree.Expression,
  sourceCode: SourceCode,
  out: Set<string>,
  seen: Set<object>
): void {
  const target = unwrap(expression);
  if (target.type === 'ArrayExpression') {
    for (const element of target.elements) {
      if (element === null || element.type === 'SpreadElement') continue;
      const value = stringLiteralValue(element);
      if (value !== null) out.add(value);
    }
    return;
  }
  if (target.type === 'NewExpression') {
    for (const argument of target.arguments) {
      if (argument.type === 'SpreadElement') continue;
      collectStringsFromCodeCollection(argument, sourceCode, out, seen);
    }
    return;
  }
  if (target.type === 'Identifier') {
    if (seen.has(target)) return;
    seen.add(target);
    const variable = resolveVariable(sourceCode, target);
    if (variable === null) return;
    for (const definition of variable.defs) {
      if (
        definition.type === 'Variable' &&
        definition.node.type === 'VariableDeclarator' &&
        definition.node.init !== null
      ) {
        collectStringsFromCodeCollection(definition.node.init, sourceCode, out, seen);
      }
    }
  }
}

/**
 * Collect every string error code compared against an error-code access in
 * `node`, including equality/inequality comparisons, array/set membership
 * checks, and calls to local single-file predicate helpers.
 */
function collectCodesInSubtree(
  node: ESTree.Node | null | undefined,
  sourceCode: SourceCode,
  out: Set<string>,
  seenHelpers: Set<object>,
  seenCollections: Set<object>
): void {
  walk(node, sourceCode.visitorKeys, current => {
    if (current.type === 'BinaryExpression') {
      const operators = new Set(['===', '!==', '==', '!=']);
      if (!operators.has(current.operator)) return;
      const left = current.left as ESTree.Expression;
      const right = current.right as ESTree.Expression;
      if (isErrorCodeAccess(left)) {
        const value = stringLiteralValue(right);
        if (value !== null) out.add(value);
      } else if (isErrorCodeAccess(right)) {
        const value = stringLiteralValue(left);
        if (value !== null) out.add(value);
      }
      return;
    }
    if (current.type !== 'CallExpression') return;
    const callee = unwrap(current.callee);
    if (callee.type === 'MemberExpression') {
      const name = memberPropertyName(callee);
      if (name !== null && (name === 'includes' || name === 'has')) {
        const argumentIsCode = current.arguments.some(
          argument => argument.type !== 'SpreadElement' && referencesErrorCode(argument)
        );
        if (argumentIsCode) {
          collectStringsFromCodeCollection(
            callee.object as ESTree.Expression,
            sourceCode,
            out,
            seenCollections
          );
        }
      }
      return;
    }
    if (callee.type === 'Identifier') {
      const localFunction = localFunctionForIdentifier(sourceCode, callee);
      if (localFunction !== null) {
        if (seenHelpers.has(localFunction)) return;
        seenHelpers.add(localFunction);
        collectCodesInSubtree(
          functionBody(localFunction),
          sourceCode,
          out,
          seenHelpers,
          seenCollections
        );
      }
    }
  });
}

function containsReturnFalse(node: ESTree.Node, visitorKeys: VisitorKeys): boolean {
  let found = false;
  walk(node, visitorKeys, current => {
    if (found) return;
    if (current.type === 'ReturnStatement') {
      if (current.argument === null) return;
      const argument = unwrap(current.argument);
      if (argument.type === 'Literal' && argument.value === false) found = true;
    }
  });
  return found;
}

function testHasCodeEquality(test: ESTree.Node, sourceCode: SourceCode): Set<string> {
  const codes = new Set<string>();
  walk(test, sourceCode.visitorKeys, current => {
    if (current.type !== 'BinaryExpression') return;
    if (current.operator !== '===' && current.operator !== '==') return;
    const left = current.left as ESTree.Expression;
    const right = current.right as ESTree.Expression;
    if (isErrorCodeAccess(left)) {
      const value = stringLiteralValue(right);
      if (value !== null) codes.add(value);
    } else if (isErrorCodeAccess(right)) {
      const value = stringLiteralValue(left);
      if (value !== null) codes.add(value);
    }
  });
  return codes;
}

/**
 * Collect the tRPC error codes used by a negated error-code denylist inside a
 * retry predicate: `code !== X`, `!(... === X)`, `!array.includes(code)`,
 * `!localHelper(error)` where the helper matches code literals, and
 * `if (code === X) return false`.
 */
function collectDenylistCodes(predicate: FunctionNode, sourceCode: SourceCode): Set<string> {
  const codes = new Set<string>();
  const seenCollections = new Set<object>();

  const visit = (node: ESTree.Node): void => {
    if (node.type === 'UnaryExpression' && node.operator === '!') {
      const argument = node.argument;
      walk(argument, sourceCode.visitorKeys, current => {
        if (current.type === 'BinaryExpression') {
          const operators = new Set(['===', '!==', '==', '!=']);
          if (!operators.has(current.operator)) return;
          const left = current.left as ESTree.Expression;
          const right = current.right as ESTree.Expression;
          if (isErrorCodeAccess(left)) {
            const value = stringLiteralValue(right);
            if (value !== null) codes.add(value);
          } else if (isErrorCodeAccess(right)) {
            const value = stringLiteralValue(left);
            if (value !== null) codes.add(value);
          }
          return;
        }
        if (current.type !== 'CallExpression') return;
        const callee = unwrap(current.callee);
        if (callee.type === 'MemberExpression') {
          const name = memberPropertyName(callee);
          if (name !== null && (name === 'includes' || name === 'has')) {
            const argumentIsCode = current.arguments.some(
              argument => argument.type !== 'SpreadElement' && referencesErrorCode(argument)
            );
            if (argumentIsCode) {
              collectStringsFromCodeCollection(
                callee.object as ESTree.Expression,
                sourceCode,
                codes,
                seenCollections
              );
            }
          }
          return;
        }
        if (callee.type === 'Identifier') {
          const localFunction = localFunctionForIdentifier(sourceCode, callee);
          if (localFunction !== null) {
            collectCodesInSubtree(
              functionBody(localFunction),
              sourceCode,
              codes,
              new Set<object>([localFunction]),
              seenCollections
            );
          }
        }
      });
      return;
    }
    if (node.type === 'BinaryExpression' && (node.operator === '!==' || node.operator === '!=')) {
      const left = node.left as ESTree.Expression;
      const right = node.right as ESTree.Expression;
      if (isErrorCodeAccess(left)) {
        const value = stringLiteralValue(right);
        if (value !== null) codes.add(value);
      } else if (isErrorCodeAccess(right)) {
        const value = stringLiteralValue(left);
        if (value !== null) codes.add(value);
      }
    }
    if (
      node.type === 'IfStatement' &&
      containsReturnFalse(node.consequent, sourceCode.visitorKeys)
    ) {
      for (const value of testHasCodeEquality(node.test, sourceCode)) {
        codes.add(value);
      }
    }
    const keys = sourceCode.visitorKeys[node.type] ?? [];
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = record[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isNode(item)) visit(item);
        }
      } else if (isNode(child)) {
        visit(child);
      }
    }
  };

  visit(functionBody(predicate));
  return codes;
}

/**
 * Require React Query retry predicates that hand-roll a negated tRPC error-code
 * denylist to cover every canonical non-retryable code or delegate to
 * `isRetryableQueryError` / `NON_RETRYABLE_QUERY_ERROR_CODES`.
 */
export const requireCanonicalNonRetryableCheckRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require React Query retry predicates to delegate non-retryable tRPC error filtering to isRetryableQueryError/NON_RETRYABLE_QUERY_ERROR_CODES or cover every canonical non-retryable error code.',
    },
    messages: {
      requireCanonicalNonRetryableCheck:
        'Retry predicate has an incomplete non-retryable tRPC error-code denylist (missing {{missing}}); use isRetryableQueryError or NON_RETRYABLE_QUERY_ERROR_CODES from @/lib/trpc/query-error, or cover all canonical codes.',
    },
  },
  createOnce(context) {
    const reported = new Set<object>();

    const analyzeFunction = (fn: FunctionNode, sourceCode: SourceCode): void => {
      if (reported.has(fn)) return;
      if (mentionsSharedHelper(fn, sourceCode.visitorKeys)) return;
      const codes = collectDenylistCodes(fn, sourceCode);
      const canonicalFound = new Set<string>();
      for (const code of codes) {
        if (CANONICAL_CODE_SET.has(code)) canonicalFound.add(code);
      }
      if (canonicalFound.size === 0) return;
      const missing = CANONICAL_NON_RETRYABLE_CODES.filter(code => !canonicalFound.has(code));
      if (missing.length === 0) return;
      reported.add(fn);
      context.report({
        node: fn,
        messageId: 'requireCanonicalNonRetryableCheck',
        data: { missing: missing.join(', ') },
      });
    };

    const analyzeValue = (value: ESTree.Expression, sourceCode: SourceCode): void => {
      const target = unwrap(value);
      if (target.type === 'ArrowFunctionExpression' || target.type === 'FunctionExpression') {
        analyzeFunction(target, sourceCode);
        return;
      }
      if (target.type === 'Identifier') {
        const localFunction = localFunctionForIdentifier(sourceCode, target);
        if (localFunction !== null) analyzeFunction(localFunction, sourceCode);
      }
    };

    return {
      FunctionDeclaration(node) {
        if (node.id !== null && node.id.name.startsWith('shouldRetry')) {
          analyzeFunction(node, context.sourceCode);
        }
      },
      VariableDeclarator(node) {
        if (
          node.id.type === 'Identifier' &&
          node.id.name.startsWith('shouldRetry') &&
          node.init !== null
        ) {
          analyzeValue(node.init, context.sourceCode);
        }
      },
      Property(node) {
        if (propertyKeyName(node) !== 'retry') return;
        analyzeValue(node.value as ESTree.Expression, context.sourceCode);
      },
    };
  },
});
