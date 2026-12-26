// Shared helpers for the native app-action contract suites. Test-only: this
// module is never imported by app code and is not collected as a suite.

// eslint-disable-next-line import/no-nodejs-modules -- vitest-only contract check, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only contract check, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';

import { expect } from 'vitest';

import {
  type AppActionId,
  type AppActionRequest,
} from '../../src/lib/app-actions/app-action-contract';

/** Reads a native source path relative to this module directory. */
export function readSource(path: string): string {
  return readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
}

/** The custom intent action prefix the Android entry points answer. */
export const ACTION_PREFIX = 'com.kilocode.kiloapp.action.';

/** `StartAgent` → `START_AGENT`. */
export function actionName(action: AppActionId): string {
  return action.replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

/** The manifest/declaration action string for one contract action. */
export function actionString(action: AppActionId): string {
  return `${ACTION_PREFIX}${actionName(action)}`;
}

/** The values, sorted for an order-insensitive comparison. */
export function sorted(values: readonly string[]): string[] {
  return values.toSorted((left, right) => left.localeCompare(right));
}

/** The body of the braced block `declaration` opens in `source`, braces balanced. */
export function swiftBlock(source: string, declaration: string): string {
  const start = source.indexOf(declaration);
  expect(start, `${declaration} is not declared`).toBeGreaterThanOrEqual(0);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') {
      depth += 1;
    } else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open, index + 1);
      }
    }
  }
  throw new Error(`${declaration} is never closed`);
}

/** One representative request per action, with the fields the grammar requires. */
export const REPRESENTATIVE: Record<AppActionId, AppActionRequest> = {
  StartAgent: { action: 'StartAgent', prompt: 'Summarize the open pull request' },
  OpenNeedsInput: { action: 'OpenNeedsInput' },
  OpenSession: { action: 'OpenSession', sessionId: 'session-under-test' },
  OpenPullRequest: {
    action: 'OpenPullRequest',
    pullRequest: 'https://github.com/Kilo-Org/cloud/pull/1',
  },
};
