import { defineRule, eslintCompatPlugin } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

import { requireEncodedRouteSegmentRule } from './rules/require-encoded-route-segment.ts';

const HOOK_NAMES = new Set(['useLocalSearchParams', 'useGlobalSearchParams']);
const NON_VALIDATING_PARSERS = new Set(['parseInt', 'parseFloat']);

type ParamBinding =
  | { readonly kind: 'value'; readonly param: string }
  | { readonly kind: 'params'; readonly params: ReadonlySet<string> };

function unwrapExpression(expression: ESTree.Expression): ESTree.Expression {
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

function declaredVariable(sourceCode: SourceCode, identifier: ESTree.Identifier): Variable | null {
  for (const scope of sourceCode.scopeManager.scopes) {
    const variable = scope.set.get(identifier.name);
    if (
      variable !== undefined &&
      variable.identifiers.some(
        candidate => candidate.start === identifier.start && candidate.end === identifier.end
      )
    ) {
      return variable;
    }
  }
  return null;
}

function pathParamNames(filename: string): {
  readonly dynamic: ReadonlySet<string>;
  readonly catchAll: ReadonlySet<string>;
} {
  const dynamic = new Set<string>();
  const catchAll = new Set<string>();
  for (const segment of filename.split(/[\\/]/u)) {
    const catchAllMatch = /^\[\[?\.\.\.([^\]]+)\]\]?(?:\..*)?$/u.exec(segment);
    if (catchAllMatch?.[1] !== undefined) {
      catchAll.add(catchAllMatch[1]);
      continue;
    }
    const dynamicMatch = /^\[([^[\]]+)\](?:\..*)?$/u.exec(segment);
    if (dynamicMatch?.[1] !== undefined) {
      dynamic.add(dynamicMatch[1]);
    }
  }
  return { dynamic, catchAll };
}

function importedHook(sourceCode: SourceCode, identifier: ESTree.IdentifierReference): boolean {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null) return false;
  return variable.defs.some(definition => {
    if (definition.type !== 'ImportBinding' || definition.parent?.type !== 'ImportDeclaration') {
      return false;
    }
    if (definition.parent.source.value !== 'expo-router') return false;
    const node = definition.node;
    if (node.type !== 'ImportSpecifier') return false;
    const imported = node.imported;
    const name = imported.type === 'Identifier' ? imported.name : imported.value;
    return name !== null && HOOK_NAMES.has(name);
  });
}

function isHookCall(sourceCode: SourceCode, node: ESTree.Node): node is ESTree.CallExpression {
  if (node.type !== 'CallExpression') return false;
  const callee = unwrapExpression(node.callee);
  return (
    callee.type === 'Identifier' &&
    importedHook(sourceCode, callee as unknown as ESTree.IdentifierReference)
  );
}

type CallWithTypeArguments = ESTree.CallExpression & {
  readonly typeArguments?: { readonly params: readonly ESTree.TSType[] } | null;
};

function callTypeArguments(call: ESTree.CallExpression): readonly ESTree.TSType[] {
  const typeArguments = (call as CallWithTypeArguments).typeArguments;
  return typeArguments?.params ?? [];
}

function isIdentifierParamName(name: string): boolean {
  return name === 'id' || name.endsWith('Id') || name.endsWith('-id');
}

function typeParamKeys(call: ESTree.CallExpression): Set<string> {
  const keys = new Set<string>();
  const [typeArgument] = callTypeArguments(call);
  if (typeArgument?.type !== 'TSTypeLiteral') return keys;
  for (const member of typeArgument.members) {
    if (member.type !== 'TSPropertySignature') continue;
    const computed = (member as { readonly computed?: boolean }).computed === true;
    const key = member.key;
    let name: string | null = null;
    if (!computed && key.type === 'Identifier') {
      name = key.name;
    } else if (key.type === 'Literal' && typeof key.value === 'string') {
      name = key.value;
    }
    if (name === null) continue;
    if (isIdentifierParamName(name)) {
      keys.add(name);
      continue;
    }
    if (member.optional === true) continue;
    const annotation = member.typeAnnotation?.typeAnnotation;
    if (annotation?.type === 'TSStringKeyword') {
      keys.add(name);
    }
  }
  return keys;
}

function patternPropertyName(property: ESTree.Property): string | null {
  if (property.computed) {
    const key = property.key;
    return key.type === 'Literal' && typeof key.value === 'string' ? key.value : null;
  }
  const key = property.key;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function boundIdentifiers(pattern: ESTree.Node): ESTree.Identifier[] {
  switch (pattern.type) {
    case 'Identifier':
      return [pattern];
    case 'AssignmentPattern':
      return boundIdentifiers(pattern.left);
    case 'RestElement':
      return boundIdentifiers(pattern.argument);
    default:
      return [];
  }
}

function memberPropertyName(node: ESTree.MemberExpression): string | null {
  if (!node.computed) {
    return node.property.type === 'Identifier' ? node.property.name : null;
  }
  return node.property.type === 'Literal' && typeof node.property.value === 'string'
    ? node.property.value
    : null;
}

function isValidatorCallee(callee: ESTree.Expression): boolean {
  const target = unwrapExpression(callee);
  if (target.type === 'Identifier') {
    if (NON_VALIDATING_PARSERS.has(target.name)) return false;
    return /^parse[A-Z]/u.test(target.name) || /FromParam$/u.test(target.name);
  }
  if (target.type === 'MemberExpression') {
    return memberPropertyName(target) === 'safeParse';
  }
  return false;
}

function isDirectValidatorArgument(node: ESTree.Node): boolean {
  let current: ESTree.Node = node;
  for (;;) {
    const parent: ESTree.Node | null | undefined = current.parent;
    if (parent === null || parent === undefined) return false;
    if (
      (parent.type === 'ParenthesizedExpression' ||
        parent.type === 'TSAsExpression' ||
        parent.type === 'TSTypeAssertion' ||
        parent.type === 'TSNonNullExpression' ||
        parent.type === 'TSSatisfiesExpression') &&
      (parent as { readonly expression?: ESTree.Node }).expression === current
    ) {
      current = parent;
      continue;
    }
    if (parent.type !== 'CallExpression') return false;
    if (!parent.arguments.includes(current as ESTree.Expression | ESTree.SpreadElement)) {
      return false;
    }
    return isValidatorCallee(parent.callee);
  }
}

function isInTypePosition(node: ESTree.Node): boolean {
  let current: ESTree.Node = node;
  let parent: ESTree.Node | null | undefined = current.parent;
  while (parent !== null && parent !== undefined) {
    if (
      parent.type === 'TSAsExpression' ||
      parent.type === 'TSTypeAssertion' ||
      parent.type === 'TSSatisfiesExpression'
    ) {
      return (parent as { readonly expression?: ESTree.Node }).expression !== current;
    }
    if (
      parent.type === 'ParenthesizedExpression' ||
      parent.type === 'ChainExpression' ||
      parent.type === 'TSNonNullExpression'
    ) {
      current = parent;
      parent = parent.parent;
      continue;
    }
    return parent.type.startsWith('TS');
  }
  return false;
}

function isNonReferenceIdentifier(node: ESTree.Identifier | ESTree.IdentifierReference): boolean {
  if (isInTypePosition(node)) return true;
  const parent: ESTree.Node | null | undefined = node.parent;
  if (parent === null || parent === undefined) return false;
  switch (parent.type) {
    case 'VariableDeclarator':
      return parent.id === node;
    case 'Property': {
      const grandparent: ESTree.Node | null | undefined = parent.parent;
      if (grandparent?.type === 'ObjectPattern' || grandparent?.type === 'ArrayPattern') {
        return true;
      }
      if (parent.shorthand) {
        return parent.value !== node;
      }
      return parent.key === node && !parent.computed;
    }
    case 'RestElement':
      return parent.argument === node;
    case 'AssignmentPattern':
      return parent.left === node;
    case 'AssignmentExpression':
      return parent.left === node;
    case 'UpdateExpression':
      return parent.argument === node;
    case 'MemberExpression':
      return parent.property === node && !parent.computed;
    case 'ImportSpecifier':
    case 'ImportDefaultSpecifier':
    case 'ImportNamespaceSpecifier':
    case 'ExportSpecifier':
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
    case 'ClassDeclaration':
    case 'ClassExpression':
    case 'MethodDefinition':
    case 'LabeledStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
    case 'CatchClause':
      return true;
    case 'JSXAttribute':
      return parent.name === node;
    default:
      return false;
  }
}

/**
 * Require a dynamic Expo Router parameter to pass through a runtime validator
 * before any other use; route generics alone do not check deep-link values.
 */
export const requireParsedParamRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require dynamic Expo Router params to be parsed with parseParam, a parse* or *FromParam helper, or safeParse before use.',
    },
    messages: {
      requireParsedParam:
        'Validate dynamic route param "{{name}}" with parseParam, a parse* / *FromParam helper, or safeParse before using it.',
    },
  },
  createOnce(context) {
    let pathParams = { dynamic: new Set<string>(), catchAll: new Set<string>() };
    let dynamicParams = new Set<string>();
    const bindings = new Map<Variable, ParamBinding>();

    const dynamicKeysForCall = (call: ESTree.CallExpression): Set<string> => {
      const keys = new Set(dynamicParams);
      for (const key of typeParamKeys(call)) {
        if (!pathParams.catchAll.has(key)) keys.add(key);
      }
      return keys;
    };

    const bindVariable = (identifier: ESTree.Identifier, binding: ParamBinding): void => {
      if (identifier.name.startsWith('_')) return;
      const variable = declaredVariable(context.sourceCode, identifier);
      if (variable !== null) bindings.set(variable, binding);
    };

    const registerPattern = (pattern: ESTree.ObjectPattern, keys: ReadonlySet<string>): void => {
      const destructuredKeys = new Set<string>();
      let restIdentifier: ESTree.Identifier | null = null;
      for (const property of pattern.properties) {
        if (property.type === 'RestElement') {
          if (property.argument.type === 'Identifier') {
            restIdentifier = property.argument;
          }
          continue;
        }
        if (property.type !== 'Property') continue;
        const key = patternPropertyName(property);
        if (key === null) continue;
        destructuredKeys.add(key);
        if (!keys.has(key)) continue;
        for (const identifier of boundIdentifiers(property.value)) {
          bindVariable(identifier, { kind: 'value', param: key });
        }
      }
      if (restIdentifier !== null) {
        const remaining = new Set([...keys].filter(key => !destructuredKeys.has(key)));
        if (remaining.size > 0) {
          bindVariable(restIdentifier, { kind: 'params', params: remaining });
        }
      }
    };

    const report = (node: ESTree.Node, name: string): void => {
      context.report({ node, messageId: 'requireParsedParam', data: { name } });
    };

    return {
      Program() {
        pathParams = pathParamNames(context.filename);
        dynamicParams = new Set(pathParams.dynamic);
        for (const key of pathParams.catchAll) {
          dynamicParams.delete(key);
        }
        bindings.clear();
      },
      VariableDeclarator(node) {
        if (node.init === null) return;
        const init = unwrapExpression(node.init);
        if (isHookCall(context.sourceCode, init)) {
          const keys = dynamicKeysForCall(init);
          if (keys.size === 0) return;
          if (node.id.type === 'ObjectPattern') {
            registerPattern(node.id, keys);
          } else if (node.id.type === 'Identifier') {
            bindVariable(node.id, { kind: 'params', params: keys });
          }
          return;
        }
        if (node.id.type === 'ObjectPattern' && init.type === 'Identifier') {
          const sourceVariable = resolveVariable(
            context.sourceCode,
            init as unknown as ESTree.IdentifierReference
          );
          const binding = sourceVariable === null ? undefined : bindings.get(sourceVariable);
          if (binding?.kind === 'params') {
            registerPattern(node.id, binding.params);
          }
        }
      },
      MemberExpression(node) {
        const key = memberPropertyName(node);
        if (key === null) return;
        const objectNode = node.object;
        if (objectNode.type === 'Super') return;
        const object = unwrapExpression(objectNode);
        let keys: ReadonlySet<string> | null = null;
        if (isHookCall(context.sourceCode, object)) {
          keys = dynamicKeysForCall(object);
        } else if (object.type === 'Identifier') {
          const variable = resolveVariable(
            context.sourceCode,
            object as unknown as ESTree.IdentifierReference
          );
          const binding = variable === null ? undefined : bindings.get(variable);
          if (binding?.kind === 'params') {
            keys = binding.params;
          }
        }
        if (keys === null || !keys.has(key)) return;
        if (isDirectValidatorArgument(node)) return;
        report(node, key);
      },
      Identifier(node) {
        if (isNonReferenceIdentifier(node)) return;
        const variable = resolveVariable(
          context.sourceCode,
          node as unknown as ESTree.IdentifierReference
        );
        if (variable === null) return;
        const binding = bindings.get(variable);
        if (binding?.kind !== 'value') return;
        if (isDirectValidatorArgument(node)) return;
        report(node, binding.param);
      },
    };
  },
});

const validatedRouteParamsPlugin = eslintCompatPlugin({
  meta: { name: 'validated-route-params' },
  rules: {
    'require-parsed-param': requireParsedParamRule,
    'require-encoded-route-segment': requireEncodedRouteSegmentRule,
  },
});

export default validatedRouteParamsPlugin;
