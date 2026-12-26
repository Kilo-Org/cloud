// Shared helpers for the native app-action contract suites. Test-only: this
// module is never imported by app code and is not collected as a suite.

// eslint-disable-next-line import/no-nodejs-modules -- vitest-only contract check, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only contract check, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';

import { type AppActionId } from '../../src/lib/app-actions/app-action-contract';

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
