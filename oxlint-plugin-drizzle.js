// Oxlint JS plugin: drizzle enforce-delete-with-where / enforce-update-with-where /
// credential-delete-owner.

function isDrizzleObjName(name, drizzleObjectName) {
  if (typeof drizzleObjectName === 'string') return name === drizzleObjectName;
  if (Array.isArray(drizzleObjectName)) {
    return drizzleObjectName.length === 0 || drizzleObjectName.includes(name);
  }
  return false;
}

function resolveMemberPath(node) {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && node.property.type === 'Identifier') {
    const objectPath = resolveMemberPath(node.object);
    return objectPath ? `${objectPath}.${node.property.name}` : null;
  }
  if (node.type === 'ThisExpression') return 'this';
  return null;
}

function isDrizzleObj(node, drizzleObjectName) {
  // Check the object the method is called on (e.g. db in db.delete, ctx.db in ctx.db.delete)
  const objectPath = resolveMemberPath(node.object);
  if (objectPath && isDrizzleObjName(objectPath, drizzleObjectName)) {
    return true;
  }
  // Also check the callee for patterns like getDb().delete(...)
  if (node.object.type === 'CallExpression') {
    const calleePath = resolveMemberPath(node.object.callee);
    if (calleePath && isDrizzleObjName(calleePath, drizzleObjectName)) {
      return true;
    }
  }
  return false;
}

function hasWhereInChain(node) {
  let current = node.parent;
  while (current) {
    if (
      current.type === 'MemberExpression' &&
      current.property.type === 'Identifier' &&
      current.property.name === 'where'
    ) {
      return true;
    }
    if (
      current.type !== 'CallExpression' &&
      current.type !== 'MemberExpression' &&
      current.type !== 'AwaitExpression'
    ) {
      break;
    }
    current = current.parent;
  }
  return false;
}

function resolveMemberExpressionPath(node) {
  let objectExpression = node.object;
  let fullName = '';
  const addToFullName = name => {
    const prefix = fullName ? '.' : '';
    fullName = `${name}${prefix}${fullName}`;
  };
  while (objectExpression) {
    if (objectExpression.type === 'MemberExpression') {
      if (objectExpression.property.type === 'Identifier') {
        addToFullName(objectExpression.property.name);
      }
      objectExpression = objectExpression.object;
    } else if (
      objectExpression.type === 'CallExpression' &&
      objectExpression.callee.type === 'Identifier'
    ) {
      addToFullName(`${objectExpression.callee.name}(...)`);
      break;
    } else if (
      objectExpression.type === 'CallExpression' &&
      objectExpression.callee.type === 'MemberExpression'
    ) {
      if (objectExpression.callee.property.type === 'Identifier') {
        addToFullName(`${objectExpression.callee.property.name}(...)`);
      }
      objectExpression = objectExpression.callee.object;
    } else if (objectExpression.type === 'Identifier') {
      addToFullName(objectExpression.name);
      break;
    } else if (objectExpression.type === 'ThisExpression') {
      addToFullName('this');
      break;
    } else {
      break;
    }
  }
  return fullName;
}

function createRule(method, messageId) {
  return {
    meta: {
      type: 'problem',
      messages: {
        [messageId]: `Without \`.where(...)\` you will ${method} all the rows in a table. Use \`{{ drizzleObjName }}.${method}(...).where(...)\` instead.`,
      },
      schema: [
        {
          type: 'object',
          properties: {
            drizzleObjectName: { type: ['string', 'array'] },
          },
          additionalProperties: false,
        },
      ],
    },
    create(context) {
      const drizzleObjectName = (context.options[0] && context.options[0].drizzleObjectName) || [];
      return {
        MemberExpression(node) {
          if (
            node.property.type === 'Identifier' &&
            node.property.name === method &&
            isDrizzleObj(node, drizzleObjectName) &&
            !hasWhereInChain(node)
          ) {
            context.report({
              node,
              messageId,
              data: { drizzleObjName: resolveMemberExpressionPath(node) },
            });
          }
        },
      };
    },
  };
}

const CREDENTIAL_TABLES = new Set(['user_auth_provider', 'passkey_credentials']);
const EFFECT_FREE_HELPERS = new Set(['deleteUserPasskeys', 'anonymizeCloudUserData']);
const RAW_CREDENTIAL_DELETE =
  /DELETE\s+FROM\s+("?\w+"?\.)?"?(user_auth_provider|passkey_credentials)\b/i;

function propertyName(node) {
  return node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier'
    ? node.property.name
    : null;
}

const ESCAPE_HELPER_NAMES = new Set([
  'escapeLikePattern',
  'escapeIlikePattern',
  'escapeLike',
  'escapeLikePrefix',
]);
const LIKE_PATTERN_CALL_NAMES = new Set(['like', 'ilike']);
const UPPERCASE_CONSTANT = /^[A-Z][A-Z0-9_]*$/;

function isUppercaseConstant(name) {
  return UPPERCASE_CONSTANT.test(name);
}

function unwrapExpression(node) {
  let current = node;
  while (
    current &&
    (current.type === 'ParenthesizedExpression' ||
      current.type === 'TSAsExpression' ||
      current.type === 'TSTypeAssertion' ||
      current.type === 'TSNonNullExpression' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'ChainExpression')
  ) {
    current = current.expression;
  }
  return current;
}

function stringLiteralValue(node) {
  const expr = unwrapExpression(node);
  if (!expr) return null;
  if (expr.type === 'Literal' && typeof expr.value === 'string') return expr.value;
  if (expr.type === 'StringLiteral') return expr.value;
  return null;
}

function regexInfo(node) {
  const expr = unwrapExpression(node);
  if (!expr) return null;
  if (expr.regex && typeof expr.regex.pattern === 'string') {
    return { pattern: expr.regex.pattern, flags: expr.regex.flags || '' };
  }
  if (typeof expr.pattern === 'string' && typeof expr.flags === 'string') {
    return { pattern: expr.pattern, flags: expr.flags };
  }
  if (expr.type === 'Literal' && expr.value instanceof RegExp) {
    return { pattern: expr.value.source, flags: expr.value.flags };
  }
  if (expr.type === 'Literal' && typeof expr.raw === 'string' && expr.raw.startsWith('/')) {
    const lastSlash = expr.raw.lastIndexOf('/');
    if (lastSlash > 0) {
      return {
        pattern: expr.raw.slice(1, lastSlash),
        flags: expr.raw.slice(lastSlash + 1),
      };
    }
  }
  return null;
}

function isEscapingCharClass(pattern, flags) {
  if (!flags.includes('g') || flags.includes('y')) return false;
  if (!pattern.startsWith('[') || !pattern.endsWith(']')) return false;
  const content = pattern.slice(1, -1);
  if (!content || content.startsWith('^')) return false;
  const chars = new Set();
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];
    if (char === '\\') {
      if (index + 1 >= content.length) return false;
      chars.add(content[index + 1]);
      index += 1;
      continue;
    }
    if (char === '[' || char === ']') return false;
    chars.add(char);
  }
  return chars.has('%') && chars.has('_') && chars.has('\\');
}

function equivalentEscapeCallback(node) {
  const fn = unwrapExpression(node);
  if (!fn || (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression')) {
    return false;
  }
  if (fn.params.length !== 1 || fn.params[0].type !== 'Identifier') return false;
  const paramName = fn.params[0].name;
  let returned = null;
  if (fn.body.type !== 'BlockStatement') {
    returned = fn.body;
  } else if (fn.body.body.length === 1 && fn.body.body[0].type === 'ReturnStatement') {
    returned = fn.body.body[0].argument;
  }
  const expression = unwrapExpression(returned);
  if (!expression) return false;
  if (expression.type === 'BinaryExpression' && expression.operator === '+') {
    const left = unwrapExpression(expression.left);
    const right = unwrapExpression(expression.right);
    const rightIsParam = right && right.type === 'Identifier' && right.name === paramName;
    return stringLiteralValue(left) === '\\' && rightIsParam;
  }
  if (expression.type === 'TemplateLiteral') {
    if (expression.expressions.length !== 1) return false;
    const first = expression.quasis[0] && expression.quasis[0].value;
    const second = expression.quasis[1] && expression.quasis[1].value;
    const firstText = first ? (first.cooked ?? first.raw) : null;
    const secondText = second ? (second.cooked ?? second.raw) : null;
    const inner = unwrapExpression(expression.expressions[0]);
    const innerIsParam = inner && inner.type === 'Identifier' && inner.name === paramName;
    return firstText === '\\' && secondText === '' && innerIsParam;
  }
  return false;
}

function isEscapeReplacement(node) {
  if (stringLiteralValue(node) === '\\$&') return true;
  return equivalentEscapeCallback(node);
}

function isEscapingReplaceCall(node) {
  const callee = node.callee;
  if (!callee || callee.type !== 'MemberExpression' || callee.computed) return false;
  if (callee.property.type !== 'Identifier' || callee.property.name !== 'replace') return false;
  if (node.arguments.length < 2) return false;
  const regex = regexInfo(node.arguments[0]);
  if (!regex || !isEscapingCharClass(regex.pattern, regex.flags)) return false;
  return isEscapeReplacement(node.arguments[1]);
}

// LIKE/ILIKE patterns treat `%`, `_` and `\` as wildcards/escapes, so user input interpolated
// into a pattern can match unintended rows unless it is escaped. This rule reports any non-literal,
// non-constant pattern expression that is not wrapped in an escaping helper or a valid character
// class replace.
const requireEscapedLikePattern = {
  meta: {
    type: 'problem',
    messages: {
      requireEscapedLikePattern:
        "Escape `%`, `_`, and `\\` in this LIKE/ILIKE pattern with `escapeLikePattern(...)` or `.replace(/[%_\\\\]/g, '\\\\$&')` so user input matches literally.",
    },
    schema: [],
  },
  create(context) {
    const bindings = new Map();
    const safeCallbackParams = new Set();
    const functionNodes = [];
    const patternCalls = [];

    function scopeNodeFor(node) {
      let current = node.parent;
      while (current) {
        if (
          current.type === 'Program' ||
          current.type === 'BlockStatement' ||
          current.type === 'FunctionDeclaration' ||
          current.type === 'FunctionExpression' ||
          current.type === 'ArrowFunctionExpression'
        ) {
          return current;
        }
        current = current.parent;
      }
      return null;
    }

    function varScopeNodeFor(node) {
      let current = node.parent;
      while (current) {
        if (
          current.type === 'Program' ||
          current.type === 'FunctionDeclaration' ||
          current.type === 'FunctionExpression' ||
          current.type === 'ArrowFunctionExpression'
        ) {
          return current;
        }
        current = current.parent;
      }
      return null;
    }

    function addBinding(scope, name, value) {
      if (!scope) return;
      let names = bindings.get(scope);
      if (!names) {
        names = new Map();
        bindings.set(scope, names);
      }
      const values = names.get(name);
      if (values) values.push(value);
      else names.set(name, [value]);
    }

    function collectPatternNames(pattern, names) {
      const node = unwrapExpression(pattern);
      if (!node) return;
      if (node.type === 'Identifier') {
        names.push(node.name);
        return;
      }
      if (node.type === 'AssignmentPattern') {
        collectPatternNames(node.left, names);
        return;
      }
      if (node.type === 'RestElement') {
        collectPatternNames(node.argument, names);
        return;
      }
      if (node.type === 'ObjectPattern') {
        for (const property of node.properties) {
          if (property.type === 'RestElement') collectPatternNames(property.argument, names);
          else collectPatternNames(property.value, names);
        }
        return;
      }
      if (node.type === 'ArrayPattern') {
        for (const element of node.elements) {
          if (element) collectPatternNames(element, names);
        }
      }
    }

    function bindVariableDeclarator(node) {
      if (!node.parent) return;
      if (node.parent.declare === true) return;
      const isConst = node.parent.kind === 'const';
      const scope = node.parent.kind === 'var' ? varScopeNodeFor(node) : scopeNodeFor(node);
      if (node.id.type !== 'Identifier') {
        const names = [];
        collectPatternNames(node.id, names);
        for (const name of names) addBinding(scope, name, { type: 'unsafe' });
        return;
      }
      if (!isConst || !node.init) {
        addBinding(scope, node.id.name, { type: 'unsafe' });
        return;
      }
      addBinding(scope, node.id.name, { type: 'expr', node: node.init });
    }

    function bindFunctionParams(fn) {
      for (const param of fn.params) {
        if (param.type === 'Identifier') {
          const value = safeCallbackParams.has(param) ? { type: 'safe' } : { type: 'unsafe' };
          addBinding(fn, param.name, value);
          continue;
        }
        const names = [];
        collectPatternNames(param, names);
        for (const name of names) addBinding(fn, name, { type: 'unsafe' });
      }
    }

    function isConstantArrayExpression(node) {
      const expr = unwrapExpression(node);
      if (!expr) return false;
      if (expr.type === 'Identifier') return isUppercaseConstant(expr.name);
      if (expr.type !== 'ArrayExpression') return false;
      return expr.elements.every(
        element => element && element.type !== 'SpreadElement' && element.type === 'Literal'
      );
    }

    function markMapCallbackParam(node) {
      const callee = node.callee;
      if (!callee || callee.type !== 'MemberExpression' || callee.computed) return;
      if (callee.property.type !== 'Identifier' || callee.property.name !== 'map') return;
      if (!isConstantArrayExpression(callee.object)) return;
      const callback = node.arguments[0];
      if (
        callback &&
        (callback.type === 'ArrowFunctionExpression' || callback.type === 'FunctionExpression') &&
        callback.params.length === 1 &&
        callback.params[0].type === 'Identifier'
      ) {
        safeCallbackParams.add(callback.params[0]);
      }
    }

    function resolveIdentifier(name, node, seen) {
      let scope = scopeNodeFor(node);
      while (scope) {
        const names = bindings.get(scope);
        if (names && names.has(name)) {
          if (seen.has(name)) return false;
          const nextSeen = new Set(seen);
          nextSeen.add(name);
          return names.get(name).every(binding => isSafeBinding(binding, nextSeen));
        }
        scope = scope.parent ? scopeNodeFor(scope) : null;
      }
      return isUppercaseConstant(name);
    }

    function isSafeBinding(binding, seen) {
      if (binding.type === 'safe') return true;
      if (binding.type === 'unsafe') return false;
      return isSafeExpression(binding.node, seen);
    }

    function isSafeExpression(input, seen = new Set()) {
      const node = unwrapExpression(input);
      if (!node) return false;
      switch (node.type) {
        case 'Literal':
        case 'StringLiteral':
        case 'NumericLiteral':
        case 'BooleanLiteral':
          return true;
        case 'TemplateLiteral':
          return node.expressions.every(expression => isSafeExpression(expression, seen));
        case 'ConditionalExpression':
          return isSafeExpression(node.consequent, seen) && isSafeExpression(node.alternate, seen);
        case 'LogicalExpression':
          return isSafeExpression(node.left, seen) && isSafeExpression(node.right, seen);
        case 'BinaryExpression':
          if (node.operator !== '+') return false;
          return isSafeExpression(node.left, seen) && isSafeExpression(node.right, seen);
        case 'Identifier':
          return resolveIdentifier(node.name, node, seen);
        case 'CallExpression':
          if (node.callee.type === 'Identifier' && ESCAPE_HELPER_NAMES.has(node.callee.name)) {
            return true;
          }
          return isEscapingReplaceCall(node);
        default:
          return false;
      }
    }

    return {
      VariableDeclarator(node) {
        bindVariableDeclarator(node);
      },
      CatchClause(node) {
        if (!node.param || !node.body) return;
        const names = [];
        collectPatternNames(node.param, names);
        for (const name of names) addBinding(node.body, name, { type: 'unsafe' });
      },
      FunctionDeclaration(node) {
        functionNodes.push(node);
      },
      FunctionExpression(node) {
        functionNodes.push(node);
      },
      ArrowFunctionExpression(node) {
        functionNodes.push(node);
      },
      CallExpression(node) {
        markMapCallbackParam(node);
        if (
          node.callee.type === 'Identifier' &&
          LIKE_PATTERN_CALL_NAMES.has(node.callee.name) &&
          node.arguments.length >= 2
        ) {
          patternCalls.push(node.arguments[1]);
        }
      },
      'Program:exit'() {
        for (const fn of functionNodes) bindFunctionParams(fn);
        for (const pattern of patternCalls) {
          if (!isSafeExpression(pattern)) {
            context.report({ node: pattern, messageId: 'requireEscapedLikePattern' });
          }
        }
      },
    };
  },
};

// UTS signs in from its own copy of each account's methods and passkeys, so a Web-only delete
// leaves the method usable there. Every delete of these rows must queue the UTS effect that removes
// the method in UTS as well, and names that effect in a reviewed disable comment.
const credentialDeleteOwner = {
  meta: {
    type: 'problem',
    messages: {
      credentialDeleteOwner:
        'Deleting `{{ table }}` rows leaves the method usable in UTS unless the same transaction queues the UTS authority effect that removes it. Queue that effect and waive this statement with `// oxlint-disable-next-line drizzle/credential-delete-owner -- <effect kind>`.',
      effectFreeCredentialDelete:
        '`{{ callee }}` deletes sign-in methods or passkeys without queuing a UTS authority effect, so they stay usable in UTS unless this transaction queues the effect that removes them. Queue that effect and waive this call with `// oxlint-disable-next-line drizzle/credential-delete-owner -- <effect kind>`.',
    },
    schema: [],
  },
  create(context) {
    const bindings = new Map();
    const deletes = [];
    const rawStatements = [];
    const effectFreeCalls = [];

    // Bindings are file-wide and scope-blind, so a name keeps every value any declaration gave it,
    // and it resolves to a credential table when any of them does: shadowing fails closed.
    function bind(name, value) {
      const values = bindings.get(name);
      if (values) values.push(value);
      else bindings.set(name, [value]);
    }

    function calleeName(callee) {
      if (callee.type !== 'Identifier') return propertyName(callee);
      const names = [callee.name, ...(bindings.get(callee.name) ?? [])];
      return names.find(name => EFFECT_FREE_HELPERS.has(name)) ?? callee.name;
    }

    function resolve(node, seen = new Set()) {
      if (!node) return null;
      if (node.type === 'Identifier') {
        if (CREDENTIAL_TABLES.has(node.name)) return node.name;
        if (seen.has(node.name)) return null;
        seen.add(node.name);
        for (const bound of bindings.get(node.name) ?? []) {
          const table =
            typeof bound === 'string'
              ? CREDENTIAL_TABLES.has(bound)
                ? bound
                : null
              : resolve(bound, new Set(seen));
          if (table) return table;
        }
        return null;
      }
      const name = propertyName(node);
      return name && CREDENTIAL_TABLES.has(name) ? name : null;
    }

    function templateText(template) {
      return template.quasis
        .map((quasi, index) => {
          const expression = template.expressions[index];
          const interpolated = expression ? (resolve(expression) ?? '${}') : '';
          return (quasi.value.cooked ?? quasi.value.raw) + interpolated;
        })
        .join('');
    }

    function rawText(argument) {
      if (!argument) return '';
      if (argument.type === 'Literal' && typeof argument.value === 'string') return argument.value;
      if (argument.type === 'TemplateLiteral') return templateText(argument);
      return '';
    }

    return {
      ImportSpecifier(node) {
        const imported =
          node.imported.type === 'Identifier' ? node.imported.name : node.imported.value;
        bind(node.local.name, imported);
      },
      VariableDeclarator(node) {
        if (node.parent.kind === 'const' && node.id.type === 'Identifier' && node.init) {
          bind(node.id.name, node.init);
        }
      },
      CallExpression(node) {
        const name = propertyName(node.callee);
        if (EFFECT_FREE_HELPERS.has(calleeName(node.callee))) effectFreeCalls.push(node);
        if (name === 'delete') {
          deletes.push(node);
        } else if (
          name === 'raw' &&
          node.callee.object.type === 'Identifier' &&
          node.callee.object.name === 'sql'
        ) {
          rawStatements.push({ node, read: () => rawText(node.arguments[0]) });
        }
      },
      TaggedTemplateExpression(node) {
        if (node.tag.type === 'Identifier' && node.tag.name === 'sql') {
          rawStatements.push({ node, read: () => templateText(node.quasi) });
        }
      },
      'Program:exit'() {
        for (const node of deletes) {
          const table = resolve(node.arguments[0]);
          if (table) context.report({ node, messageId: 'credentialDeleteOwner', data: { table } });
        }
        for (const node of effectFreeCalls) {
          const callee = calleeName(node.callee);
          const capture = node.arguments[2];
          const effectFree =
            callee === 'deleteUserPasskeys' ||
            (callee === 'anonymizeCloudUserData' &&
              capture !== undefined &&
              !(capture.type === 'Literal' && capture.value === true));
          if (effectFree) {
            context.report({ node, messageId: 'effectFreeCredentialDelete', data: { callee } });
          }
        }
        for (const { node, read } of rawStatements) {
          const match = RAW_CREDENTIAL_DELETE.exec(read());
          if (match) {
            context.report({ node, messageId: 'credentialDeleteOwner', data: { table: match[2] } });
          }
        }
      },
    };
  },
};

module.exports = {
  rules: {
    'enforce-delete-with-where': createRule('delete', 'enforceDeleteWithWhere'),
    'enforce-update-with-where': createRule('update', 'enforceUpdateWithWhere'),
    'credential-delete-owner': credentialDeleteOwner,
    'require-escaped-like-pattern': requireEscapedLikePattern,
  },
};
