import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

import { isDateObject, memberPropertyName, unwrap } from './no-date-parse.ts';

const EPOCH_MS_FIELD_NAMES = new Set(['dataUpdatedAt', 'errorUpdatedAt', 'staleAt', 'confirmedAt']);

const DATE_ONLY_FIELD_NAMES = new Set([
  'retiresOn',
  'retires_on',
  'expiryDate',
  'expiry_date',
  'inviteDate',
  'invite_date',
]);

const TIMESTAMP_FIELD_PATTERN =
  /^(?:[a-z][A-Za-z0-9_]*(?:At|On|Timestamp)|[a-z][A-Za-z0-9_]*(?:_at|_date|_timestamp)|statusSince|status_since|timestamp)$/;

function timestampFieldName(expression: ESTree.Expression): string | null {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return target.name;
  }
  if (target.type === 'MemberExpression') {
    return memberPropertyName(target);
  }
  return null;
}

function isBackendTimestampField(expression: ESTree.Expression): boolean {
  const name = timestampFieldName(expression);
  if (name === null || EPOCH_MS_FIELD_NAMES.has(name)) {
    return false;
  }
  return DATE_ONLY_FIELD_NAMES.has(name) || TIMESTAMP_FIELD_PATTERN.test(name);
}

/**
 * Require backend timestamp strings to be parsed through parseTimestamp()
 * rather than passed directly to new Date(), which Hermes cannot reliably
 * parse for PostgreSQL timestamps or date-only strings.
 */
export const noNewDateTimestampRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow new Date() calls on backend timestamp string fields; use parseTimestamp() so Hermes handles PostgreSQL timestamps and date-only strings.',
    },
    messages: {
      noNewDateTimestamp:
        'Use parseTimestamp() from @/lib/utils (or normalize the timestamp inline in a stringified widget layout) instead of passing a backend timestamp string directly to new Date(); Hermes cannot reliably parse PostgreSQL timestamps or date-only strings.',
    },
  },
  createOnce(context) {
    return {
      NewExpression(node) {
        if (!isDateObject(node.callee as ESTree.Expression)) return;
        if (node.arguments.length !== 1) return;
        const argument = node.arguments[0];
        if (argument === undefined || argument.type === 'SpreadElement') return;
        if (!isBackendTimestampField(argument as ESTree.Expression)) return;
        context.report({ node, messageId: 'noNewDateTimestamp' });
      },
    };
  },
});
