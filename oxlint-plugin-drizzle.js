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
  },
};
