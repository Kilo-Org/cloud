import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const SONNER_NATIVE_MODULE = 'sonner-native';
const MEANINGFUL_TOAST_METHODS = new Set(['success', 'error', 'warning']);

type Node = ESTree.Node;
type Expression = ESTree.Expression;

type ImportBinding = {
  source: string;
  imported: string;
  typeOnly: boolean;
};

function unwrapExpression(expression: Expression): Expression {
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
        current = (current as { readonly expression: Expression }).expression;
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
  const property = unwrapExpression(member.property as Expression);
  if (property.type === 'Literal' && typeof property.value === 'string') {
    return property.value;
  }
  if (
    property.type === 'TemplateLiteral' &&
    property.expressions.length === 0 &&
    property.quasis.length === 1
  ) {
    return property.quasis[0]?.value.cooked ?? property.quasis[0]?.value.raw ?? null;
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

function importBindingForVariable(variable: Variable): ImportBinding | null {
  for (const definition of variable.defs) {
    if (definition.type !== 'ImportBinding') continue;
    const parent = definition.parent;
    if (parent?.type !== 'ImportDeclaration') continue;
    const source = parent.source.value;
    if (typeof source !== 'string') continue;
    const node = definition.node as Node;
    let imported: string;
    let specifierTypeOnly = false;
    if (node.type === 'ImportSpecifier') {
      const importedNode = node.imported;
      if (importedNode.type === 'Identifier') {
        imported = importedNode.name;
      } else if (typeof importedNode.value === 'string') {
        imported = importedNode.value;
      } else {
        continue;
      }
      specifierTypeOnly = (node as { readonly importKind?: string }).importKind === 'type';
    } else if (node.type === 'ImportDefaultSpecifier') {
      imported = 'default';
    } else if (node.type === 'ImportNamespaceSpecifier') {
      imported = '*';
    } else {
      continue;
    }
    const declaration = parent as { readonly importKind?: string };
    return {
      source,
      imported,
      typeOnly: declaration.importKind === 'type' || specifierTypeOnly,
    };
  }
  return null;
}

function isSonnerImport(expression: Expression, sourceCode: SourceCode): ImportBinding | null {
  const target = unwrapExpression(expression);
  if (target.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null) return null;
  const binding = importBindingForVariable(variable);
  if (binding === null || binding.typeOnly || binding.source !== SONNER_NATIVE_MODULE) {
    return null;
  }
  return binding;
}

function isSonnerToastObject(expression: Expression, sourceCode: SourceCode): boolean {
  const target = unwrapExpression(expression);
  if (target.type === 'Identifier') {
    const binding = isSonnerImport(target, sourceCode);
    return binding !== null && binding.imported === 'toast';
  }
  if (target.type === 'MemberExpression' && memberPropertyName(target) === 'toast') {
    const binding = isSonnerImport(target.object as Expression, sourceCode);
    return binding !== null && binding.imported === '*';
  }
  return false;
}

/**
 * Require consequential sonner-native toast calls (`success`, `error`,
 * `warning`) to route through the announcingToast adapter so the visible toast
 * is also announced to screen readers.
 */
export const requireAnnouncingToastRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require consequential sonner-native toast methods (success, error, warning) to use announcingToast from @/lib/a11y/announcing-toast so screen readers announce the outcome.',
    },
    messages: {
      directConsequentialToast:
        'Route consequential sonner-native toast.{{method}} through announcingToast from @/lib/a11y/announcing-toast so screen readers announce the outcome.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const { sourceCode } = context;
        const callee = unwrapExpression(node.callee);
        if (callee.type !== 'MemberExpression') return;
        const method = memberPropertyName(callee);
        if (method === null || !MEANINGFUL_TOAST_METHODS.has(method)) return;
        if (!isSonnerToastObject(callee.object as Expression, sourceCode)) return;
        context.report({
          node,
          messageId: 'directConsequentialToast',
          data: { method },
        });
      },
    };
  },
});
