import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const REGEX_METHODS = new Set(['replace', 'replaceAll', 'match', 'matchAll', 'search']);
const LOWERCASE_METHODS = new Set(['toLowerCase', 'toLocaleLowerCase']);

type RegexLiteral = ESTree.Literal & {
  readonly regex: { readonly pattern: string; readonly flags: string };
};

function unwrap(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  for (;;) {
    switch (current.type) {
      case 'ParenthesizedExpression':
        current = current.expression;
        continue;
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

function isRegexLiteral(expression: ESTree.Expression): expression is RegexLiteral {
  const target = unwrap(expression);
  return (
    target.type === 'Literal' &&
    'regex' in target &&
    typeof (target as RegexLiteral).regex === 'object'
  );
}

function isCaseSensitiveGitSuffixRegex(regex: {
  readonly pattern: string;
  readonly flags: string;
}) {
  if (regex.flags.includes('i')) return false;
  const pattern = regex.pattern;
  if (!pattern.endsWith('$')) return false;
  const withoutAnchor = pattern.slice(0, -1).replace(/\)+$/, '').toLowerCase();
  return withoutAnchor.endsWith('\\.git') || withoutAnchor.endsWith('.git');
}

function isLowercaseGitSuffixRegex(regex: { readonly pattern: string; readonly flags: string }) {
  if (!isCaseSensitiveGitSuffixRegex(regex)) return false;
  const withoutAnchor = regex.pattern.slice(0, -1).replace(/\)+$/, '');
  return withoutAnchor.endsWith('\\.git') || withoutAnchor.endsWith('.git');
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

function isLowercasedReceiver(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    if (callee.type !== 'MemberExpression') return false;
    const method = memberPropertyName(callee);
    return method !== null && LOWERCASE_METHODS.has(method);
  }
  if (target.type !== 'Identifier') return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null || seen.has(variable)) return false;
  seen.add(variable);
  try {
    return (
      variable.defs.length > 0 &&
      variable.defs.every(
        definition =>
          definition.type === 'Variable' &&
          definition.node.type === 'VariableDeclarator' &&
          definition.node.init !== null &&
          isLowercasedReceiver(sourceCode, definition.node.init, new Set(seen))
      )
    );
  } finally {
    seen.delete(variable);
  }
}

/**
 * Require `.git` suffix checks and replacements in git URL helpers to be
 * case-insensitive, since clone URLs may carry `.git` in any case.
 */
export const requireCaseInsensitiveGitSuffixRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require case-insensitive `.git` suffix checks and replacements in git URL helpers.',
    },
    messages: {
      caseSensitiveGitSuffix:
        'Handle the trailing `.git` suffix case-insensitively (use a `/i` regex or lowercase the value) so `.GIT` clone URLs are stripped consistently.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node: ESTree.CallExpression) {
        const callee = unwrap(node.callee);
        if (callee.type !== 'MemberExpression') return;
        const method = memberPropertyName(callee);
        if (method === null) return;

        if (method === 'endsWith') {
          const [argument] = node.arguments;
          if (argument === undefined || argument.type === 'SpreadElement') return;
          const suffix = staticStringValue(argument);
          if (suffix === null || suffix.toLowerCase() !== '.git') return;
          const receiver = callee.object as ESTree.Expression;
          if (suffix === '.git' && isLowercasedReceiver(context.sourceCode, receiver, new Set())) {
            return;
          }
          context.report({ node, messageId: 'caseSensitiveGitSuffix' });
          return;
        }

        if (method === 'test') {
          const receiver = unwrap(callee.object as ESTree.Expression);
          if (!isRegexLiteral(receiver)) return;
          if (!isCaseSensitiveGitSuffixRegex(receiver.regex)) return;
          const [argument] = node.arguments;
          if (
            argument !== undefined &&
            argument.type !== 'SpreadElement' &&
            isLowercasedReceiver(context.sourceCode, argument, new Set())
          ) {
            return;
          }
          context.report({ node, messageId: 'caseSensitiveGitSuffix' });
          return;
        }

        if (!REGEX_METHODS.has(method)) return;
        const [argument] = node.arguments;
        if (argument === undefined || argument.type === 'SpreadElement') return;
        if (!isRegexLiteral(argument)) return;
        if (!isCaseSensitiveGitSuffixRegex(argument.regex)) return;
        if (
          isLowercaseGitSuffixRegex(argument.regex) &&
          isLowercasedReceiver(context.sourceCode, callee.object as ESTree.Expression, new Set())
        ) {
          return;
        }
        context.report({ node, messageId: 'caseSensitiveGitSuffix' });
      },
    };
  },
});
