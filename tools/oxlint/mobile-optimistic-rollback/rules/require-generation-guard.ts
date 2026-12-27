import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const CACHE_WRITE_METHODS = new Set(['setQueryData', 'setQueriesData', 'removeQueries']);
const GENERATION_GUARD = 'isLatestMutationGeneration';

type Node = ESTree.Node;
type Expression = ESTree.Expression;

type GuardState = 'guard' | 'not-guard' | 'unknown';

type GuardEffect = {
  readonly ifTrue: GuardState;
  readonly ifFalse: GuardState;
};

const UNKNOWN_EFFECT: GuardEffect = { ifTrue: 'unknown', ifFalse: 'unknown' };

function unwrap(expression: Expression): Expression {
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
        current = (current as { expression: Expression }).expression;
        continue;
      default:
        return current;
    }
  }
}

function isNode(value: unknown): value is Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { type: unknown }).type === 'string'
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

function isGenerationGuardCall(expression: Expression): boolean {
  const value = unwrap(expression);
  if (value.type !== 'CallExpression') return false;
  const callee = unwrap(value.callee);
  if (callee.type === 'Identifier') return callee.name === GENERATION_GUARD;
  if (callee.type === 'MemberExpression') {
    return memberPropertyName(callee) === GENERATION_GUARD;
  }
  return false;
}

/** Conjunction of two guard conclusions: unknown is the identity. */
function combineConjunction(left: GuardState, right: GuardState): GuardState {
  if (left === 'unknown') return right;
  if (right === 'unknown') return left;
  return left === right ? left : 'unknown';
}

/** Disjunction of two guard conclusions: both sides must agree. */
function combineDisjunction(left: GuardState, right: GuardState): GuardState {
  if (left === 'unknown' || right === 'unknown') return 'unknown';
  return left === right ? left : 'unknown';
}

/**
 * What a condition being true or false proves about the generation guard.
 * Only calls to `isLatestMutationGeneration(...)` and boolean combinations of
 * them establish a proof; everything else is unknown and fails closed.
 */
function guardEffect(expression: Expression): GuardEffect {
  const value = unwrap(expression);
  if (isGenerationGuardCall(value)) {
    return { ifTrue: 'guard', ifFalse: 'not-guard' };
  }
  switch (value.type) {
    case 'UnaryExpression': {
      if (value.operator !== '!') return UNKNOWN_EFFECT;
      const inner = guardEffect(value.argument as Expression);
      return { ifTrue: inner.ifFalse, ifFalse: inner.ifTrue };
    }
    case 'LogicalExpression': {
      const left = guardEffect(value.left as Expression);
      const right = guardEffect(value.right as Expression);
      if (value.operator === '&&') {
        return {
          ifTrue: combineConjunction(left.ifTrue, right.ifTrue),
          ifFalse: combineDisjunction(left.ifFalse, right.ifFalse),
        };
      }
      if (value.operator === '||') {
        return {
          ifTrue: combineDisjunction(left.ifTrue, right.ifTrue),
          ifFalse: combineConjunction(left.ifFalse, right.ifFalse),
        };
      }
      return UNKNOWN_EFFECT;
    }
    default:
      return UNKNOWN_EFFECT;
  }
}

function statementAlwaysExits(node: Node): boolean {
  switch (node.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return true;
    case 'BlockStatement':
      return node.body.some(statement => statementAlwaysExits(statement));
    case 'IfStatement':
      return (
        node.alternate !== null &&
        node.alternate !== undefined &&
        statementAlwaysExits(node.consequent) &&
        statementAlwaysExits(node.alternate)
      );
    default:
      return false;
  }
}

function isCacheWriteCall(node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee);
  return (
    callee.type === 'MemberExpression' && CACHE_WRITE_METHODS.has(memberPropertyName(callee) ?? '')
  );
}

type Report = (node: Node) => void;

const SKIPPED_KEYS = new Set([
  'parent',
  'loc',
  'range',
  'start',
  'end',
  'type',
  'typeAnnotation',
  'typeArguments',
  'typeParameters',
  'returnType',
]);

function walkStatements(statements: readonly Node[], guarded: boolean, report: Report): void {
  let current = guarded;
  for (const statement of statements) {
    current = walkStatement(statement, current, report);
  }
}

function walkStatement(node: Node, guarded: boolean, report: Report): boolean {
  if (node.type === 'IfStatement') {
    const effect = guardEffect(node.test as Expression);
    walkStatement(node.consequent, guarded || effect.ifTrue === 'guard', report);
    if (node.alternate !== null && node.alternate !== undefined) {
      walkStatement(node.alternate, guarded || effect.ifFalse === 'guard', report);
    }
    if (guarded) return true;
    const consequentExits = statementAlwaysExits(node.consequent);
    const alternateExits =
      node.alternate !== null &&
      node.alternate !== undefined &&
      statementAlwaysExits(node.alternate);
    if (consequentExits && effect.ifFalse === 'guard') return true;
    if (alternateExits && effect.ifTrue === 'guard') return true;
    return false;
  }
  walkNode(node, guarded, report);
  return guarded;
}

function walkNode(node: Node, guarded: boolean, report: Report): void {
  if (node.type === 'CallExpression') {
    if (!guarded && isCacheWriteCall(node)) report(node);
  } else if (node.type === 'BlockStatement') {
    walkStatements(node.body, guarded, report);
    return;
  } else if (node.type === 'LogicalExpression') {
    const effect = guardEffect(node.left as Expression);
    walkNode(node.left as Node, guarded, report);
    if (node.operator === '&&') {
      walkNode(node.right as Node, guarded || effect.ifTrue === 'guard', report);
      return;
    }
    if (node.operator === '||') {
      walkNode(node.right as Node, guarded || effect.ifFalse === 'guard', report);
      return;
    }
    walkNode(node.right as Node, guarded, report);
    return;
  } else if (node.type === 'ConditionalExpression') {
    const effect = guardEffect(node.test as Expression);
    walkNode(node.test as Node, guarded, report);
    walkNode(node.consequent as Node, guarded || effect.ifTrue === 'guard', report);
    walkNode(node.alternate as Node, guarded || effect.ifFalse === 'guard', report);
    return;
  } else if (node.type === 'IfStatement') {
    walkStatement(node, guarded, report);
    return;
  }

  const current = node as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(current)) {
    if (SKIPPED_KEYS.has(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) walkNode(item, guarded, report);
      }
    } else if (isNode(value)) {
      walkNode(value, guarded, report);
    }
  }
}

function propertyName(property: ESTree.Property): string | null {
  if (!property.computed) {
    const key = property.key;
    if (key.type === 'Identifier') return key.name;
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    return null;
  }
  const key = property.key;
  return key.type === 'Literal' && typeof key.value === 'string' ? key.value : null;
}

function mutationOnErrorHandler(
  property: ESTree.Property
): ESTree.FunctionExpression | ESTree.ArrowFunctionExpression | null {
  if (propertyName(property) !== 'onError') return null;
  const value = property.value as Node;
  if (value.type !== 'ArrowFunctionExpression' && value.type !== 'FunctionExpression') return null;
  const params = value.params;
  if (params.length < 3) return null;
  // A third parameter is the mutation context; a rest parameter is not.
  if (params[2]?.type === 'RestElement') return null;
  return value;
}

/**
 * Require optimistic cache rollback writes in a mutation `onError` handler
 * (one that receives the mutation context as its third parameter) to be fenced
 * by `isLatestMutationGeneration(...)` so an older failed mutation cannot
 * overwrite a newer optimistic write.
 */
export const requireGenerationGuardRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require optimistic cache rollback writes in mutation onError handlers to be fenced by isLatestMutationGeneration(...).',
    },
    messages: {
      missingGenerationGuard:
        'Fence this optimistic rollback with isLatestMutationGeneration(key, context.generation) so a failed older mutation cannot overwrite a newer optimistic write.',
    },
  },
  createOnce(context) {
    return {
      Property(node) {
        const handler = mutationOnErrorHandler(node);
        if (handler === null) return;
        const body = handler.body;
        const report: Report = reportedNode => {
          context.report({ node: reportedNode, messageId: 'missingGenerationGuard' });
        };
        if (body.type === 'BlockStatement') {
          walkStatements(body.body, false, report);
        } else {
          walkNode(body as Node, false, report);
        }
      },
    };
  },
});
