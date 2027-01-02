import { defineRule } from '@oxlint/plugins';

import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const ARITHMETIC_OPERATORS = new Set(['+', '-', '*', '/', '%', '**']);
const COMPARISON_OPERATORS = new Set(['<', '<=', '>', '>=', '==', '!=', '===', '!==']);

type GuardKind = 'goodWhenTrue' | 'goodWhenFalse';
type GuardFunction = 'isFinite' | 'isNaN';

type GuardTarget =
  | { readonly kind: 'variable'; readonly variable: Variable }
  | { readonly kind: 'parse'; readonly text: string };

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

function isDateObject(node: ESTree.Expression): boolean {
  const target = unwrap(node);
  if (target.type === 'Identifier') {
    return target.name === 'Date';
  }
  if (target.type !== 'MemberExpression') {
    return false;
  }
  if (memberPropertyName(target) !== 'Date') {
    return false;
  }
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function isDateParseFunction(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'MemberExpression') return false;
  return memberPropertyName(target) === 'parse' && isDateObject(target.object as ESTree.Expression);
}

function isDateParseCall(node: ESTree.Expression): node is ESTree.CallExpression {
  const target = unwrap(node);
  return target.type === 'CallExpression' && isDateParseFunction(target.callee);
}

function guardFunction(callee: ESTree.Expression): GuardFunction | null {
  const target = unwrap(callee);
  if (target.type === 'Identifier') {
    if (target.name === 'isFinite') return 'isFinite';
    if (target.name === 'isNaN') return 'isNaN';
    return null;
  }
  if (target.type !== 'MemberExpression') return null;
  const name = memberPropertyName(target);
  if (name !== 'isFinite' && name !== 'isNaN') return null;
  const object = unwrap(target.object as ESTree.Expression);
  if (object.type === 'Identifier' && object.name === 'Number') {
    return name;
  }
  if (isGlobalName(object, 'globalThis')) {
    return name;
  }
  if (object.type === 'MemberExpression') {
    return memberPropertyName(object) === 'Number' &&
      isGlobalName(object.object as ESTree.Expression, 'globalThis')
      ? name
      : null;
  }
  return null;
}

function isTimerFunction(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return target.name === 'setTimeout' || target.name === 'setInterval';
  }
  if (target.type !== 'MemberExpression') return false;
  const name = memberPropertyName(target);
  if (name !== 'setTimeout' && name !== 'setInterval') return false;
  return isGlobalName(target.object as ESTree.Expression, 'globalThis');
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

function variableDeclarator(variable: Variable): ESTree.VariableDeclarator | null {
  if (variable.defs.length !== 1) return null;
  const [definition] = variable.defs;
  return definition?.type === 'Variable' && definition.node.type === 'VariableDeclarator'
    ? definition.node
    : null;
}

function isStableBinding(variable: Variable, declarator: ESTree.VariableDeclarator): boolean {
  return (
    declarator.parent.type === 'VariableDeclaration' &&
    variable.references.every(reference => reference.init || !reference.isWrite())
  );
}

function guardTargetMatches(
  expression: ESTree.Expression,
  target: GuardTarget,
  sourceCode: SourceCode
): boolean {
  const argument = unwrap(expression);
  if (isDateParseCall(argument)) {
    return target.kind === 'parse' && sourceCode.getText(argument) === target.text;
  }
  if (argument.type !== 'Identifier') return false;
  if (target.kind !== 'variable') return false;
  const variable = resolveVariable(sourceCode, argument);
  return variable !== null && variable === target.variable;
}

function guardKindForTest(
  test: ESTree.Expression,
  target: GuardTarget,
  sourceCode: SourceCode
): GuardKind | null {
  const expression = unwrap(test);
  if (expression.type === 'UnaryExpression' && expression.operator === '!') {
    const inner = guardKindForTest(expression.argument, target, sourceCode);
    if (inner === 'goodWhenTrue') return 'goodWhenFalse';
    if (inner === 'goodWhenFalse') return 'goodWhenTrue';
    return null;
  }
  if (expression.type !== 'CallExpression') return null;
  const guard = guardFunction(expression.callee);
  if (guard === null) return null;
  if (expression.arguments.length !== 1) return null;
  const [argument] = expression.arguments;
  if (argument.type === 'SpreadElement') return null;
  if (!guardTargetMatches(argument, target, sourceCode)) return null;
  return guard === 'isFinite' ? 'goodWhenTrue' : 'goodWhenFalse';
}

function expressionTarget(
  expression: ESTree.Expression,
  sourceCode: SourceCode,
  visited: Set<Variable>
): GuardTarget | null {
  const target = unwrap(expression);
  if (isDateParseCall(target)) {
    return { kind: 'parse', text: sourceCode.getText(target) };
  }
  if (target.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, target);
  if (variable === null || visited.has(variable)) return null;
  const declarator = variableDeclarator(variable);
  if (declarator?.init === null || declarator?.init === undefined) return null;
  if (!isStableBinding(variable, declarator)) return null;
  visited.add(variable);
  const result = isUnguardedParseExpression(declarator.init, sourceCode, visited)
    ? { kind: 'variable' as const, variable }
    : null;
  visited.delete(variable);
  return result;
}

function isGuardedBranch(
  expression: ESTree.Expression,
  test: ESTree.Expression,
  position: 'consequent' | 'alternate',
  sourceCode: SourceCode,
  visited: Set<Variable>
): boolean {
  const target = expressionTarget(expression, sourceCode, visited);
  if (target === null) return false;
  const kind = guardKindForTest(test, target, sourceCode);
  return position === 'consequent' ? kind === 'goodWhenTrue' : kind === 'goodWhenFalse';
}

function isUnguardedParseExpression(
  expression: ESTree.Expression,
  sourceCode: SourceCode,
  visited: Set<Variable> = new Set()
): boolean {
  const target = unwrap(expression);
  if (isDateParseCall(target)) return true;
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target);
    if (variable === null || visited.has(variable)) return false;
    const declarator = variableDeclarator(variable);
    if (declarator?.init === null || declarator?.init === undefined) return false;
    if (!isStableBinding(variable, declarator)) return false;
    visited.add(variable);
    const result = isUnguardedParseExpression(declarator.init, sourceCode, visited);
    visited.delete(variable);
    return result;
  }
  if (target.type === 'LogicalExpression') {
    if (target.operator === '||') {
      return isUnguardedParseExpression(target.right, sourceCode, visited);
    }
    if (target.operator === '??') {
      return (
        isUnguardedParseExpression(target.left, sourceCode, visited) ||
        isUnguardedParseExpression(target.right, sourceCode, visited)
      );
    }
    return false;
  }
  if (target.type === 'ConditionalExpression') {
    for (const [branch, position] of [
      [target.consequent, 'consequent'],
      [target.alternate, 'alternate'],
    ] as const) {
      if (!isUnguardedParseExpression(branch, sourceCode, visited)) continue;
      if (!isGuardedBranch(branch, target.test, position, sourceCode, visited)) return true;
    }
    return false;
  }
  return false;
}

function terminates(statement: ESTree.Statement): boolean {
  switch (statement.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return true;
    case 'BlockStatement': {
      const last = statement.body[statement.body.length - 1];
      return last !== undefined && terminates(last);
    }
    case 'IfStatement': {
      return (
        statement.alternate !== null &&
        terminates(statement.consequent) &&
        terminates(statement.alternate)
      );
    }
    default:
      return false;
  }
}

function earlyGuardCovers(
  statement: ESTree.Statement,
  target: GuardTarget,
  sourceCode: SourceCode
): boolean {
  if (statement.type !== 'IfStatement') return false;
  const kind = guardKindForTest(statement.test, target, sourceCode);
  if (kind === null) return false;
  if (kind === 'goodWhenFalse' && terminates(statement.consequent)) return true;
  if (kind === 'goodWhenTrue' && statement.alternate !== null && terminates(statement.alternate)) {
    return true;
  }
  return false;
}

function isGuardCovered(
  useNode: ESTree.Node,
  target: GuardTarget,
  sourceCode: SourceCode
): boolean {
  let child: ESTree.Node = useNode;
  let current: ESTree.Node | null = useNode.parent;
  while (current !== null) {
    if (current.type === 'IfStatement') {
      if (child === current.consequent) {
        if (guardKindForTest(current.test, target, sourceCode) === 'goodWhenTrue') return true;
      } else if (child === current.alternate) {
        if (guardKindForTest(current.test, target, sourceCode) === 'goodWhenFalse') return true;
      }
    } else if (current.type === 'ConditionalExpression') {
      if (child === current.consequent) {
        if (guardKindForTest(current.test, target, sourceCode) === 'goodWhenTrue') return true;
      } else if (child === current.alternate) {
        if (guardKindForTest(current.test, target, sourceCode) === 'goodWhenFalse') return true;
      }
    } else if (current.type === 'LogicalExpression' && child === current.right) {
      const kind = guardKindForTest(current.left, target, sourceCode);
      if (current.operator === '&&' && kind === 'goodWhenTrue') return true;
      if (current.operator === '||' && kind === 'goodWhenFalse') return true;
    } else if (current.type === 'BlockStatement' || current.type === 'Program') {
      const body = current.body;
      const index = body.indexOf(child as ESTree.Statement);
      if (index > 0) {
        for (let position = 0; position < index; position += 1) {
          const statement = body[position];
          if (statement !== undefined && earlyGuardCovers(statement, target, sourceCode)) {
            return true;
          }
        }
      }
    }
    child = current;
    current = current.parent;
  }
  return false;
}

/**
 * Report Date.parse() results (directly or through a variable alias) that reach
 * arithmetic, numeric comparisons, or timer delay arguments without a
 * finite/NaN guard. `|| fallback` guards a value because NaN is falsy; `??` does
 * not.
 */
export const noUnguardedDateParseRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow unguarded Date.parse() results in arithmetic, numeric comparisons, and timer delays so malformed timestamps cannot yield NaN.',
    },
    messages: {
      noUnguardedDateParse:
        'Guard Date.parse() with a finite/NaN check (for example Number.isFinite(...), an `if` guard, or `|| fallback`) before using it in arithmetic, comparisons, or timer delays; `??` does not catch NaN.',
    },
  },
  createOnce(context) {
    const reported = new Set<ESTree.Node>();

    const report = (node: ESTree.Node) => {
      if (reported.has(node)) return;
      reported.add(node);
      context.report({ node, messageId: 'noUnguardedDateParse' });
    };

    const collectUnguarded = (expression: ESTree.Expression, sourceCode: SourceCode) => {
      const target = unwrap(expression);
      if (target.type === 'Identifier') {
        const variable = resolveVariable(sourceCode, target);
        if (variable === null) return;
        if (!isUnguardedParseExpression(target, sourceCode)) return;
        const guardTarget: GuardTarget = { kind: 'variable', variable };
        if (!isGuardCovered(target, guardTarget, sourceCode)) report(target);
        return;
      }
      if (isDateParseCall(target)) {
        const guardTarget: GuardTarget = {
          kind: 'parse',
          text: sourceCode.getText(target),
        };
        if (!isGuardCovered(target, guardTarget, sourceCode)) report(target);
        return;
      }
      if (target.type === 'LogicalExpression') {
        if (target.operator === '||') {
          const left = unwrap(target.left);
          const leftIsLeaf = isDateParseCall(left) || left.type === 'Identifier';
          if (leftIsLeaf && isUnguardedParseExpression(left, sourceCode)) {
            // The `||` fallback catches NaN on the left; the right side still flows through.
          } else {
            collectUnguarded(left, sourceCode);
          }
          collectUnguarded(target.right, sourceCode);
        } else {
          collectUnguarded(target.left, sourceCode);
          collectUnguarded(target.right, sourceCode);
        }
        return;
      }
      if (target.type === 'ConditionalExpression') {
        collectUnguarded(target.consequent, sourceCode);
        collectUnguarded(target.alternate, sourceCode);
        return;
      }
      if (target.type === 'SequenceExpression') {
        const last = target.expressions[target.expressions.length - 1];
        if (last !== undefined) collectUnguarded(last, sourceCode);
      }
    };

    return {
      BinaryExpression(node: ESTree.BinaryExpression) {
        if (!ARITHMETIC_OPERATORS.has(node.operator) && !COMPARISON_OPERATORS.has(node.operator)) {
          return;
        }
        const sourceCode = context.sourceCode;
        collectUnguarded(node.left, sourceCode);
        collectUnguarded(node.right, sourceCode);
      },
      UnaryExpression(node: ESTree.UnaryExpression) {
        if (node.operator !== '-' && node.operator !== '+') return;
        collectUnguarded(node.argument, context.sourceCode);
      },
      CallExpression(node: ESTree.CallExpression) {
        if (!isTimerFunction(node.callee)) return;
        const delay = node.arguments[1];
        if (delay === undefined || delay.type === 'SpreadElement') return;
        collectUnguarded(delay, context.sourceCode);
      },
    };
  },
});
