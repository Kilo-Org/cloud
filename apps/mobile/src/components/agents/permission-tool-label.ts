import { displaySafeText } from '@kilocode/app-shared/display-text';

import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { PERMISSION_SUBJECT_KEYS, TOOL_LABEL_KEYS } from './tool-label-keys';

/**
 * Some permission ids arrive namespaced (`file_write`, `bash_read`). Strip the
 * namespace before the lookup; an id that misses both still returns raw.
 */
const TOOL_NAMESPACE_PREFIXES = ['file_', 'bash_'] as const;

type LabelTable = typeof TOOL_LABEL_KEYS | typeof PERMISSION_SUBJECT_KEYS;

function ownKey(table: LabelTable, id: string): string | undefined {
  return Object.hasOwn(table, id) ? (table as Record<string, string>)[id] : undefined;
}

function stripNamespace(permission: string): string {
  for (const prefix of TOOL_NAMESPACE_PREFIXES) {
    if (permission.startsWith(prefix)) {
      return permission.slice(prefix.length);
    }
  }
  return permission;
}

/**
 * The localized permission subject for interpolation into
 * `agentChat.permissionCard.allowQuestion`. An unknown id — one a newer CLI
 * sends before this app knows it — is never `capitalize`d, so code never forces
 * English casing onto text the catalog owns. It is untrusted text a person
 * approves, so its invisible characters are spelled out and its direction is
 * pinned, as the card does for the command and the patterns.
 */
export function permissionToolLabel(permission: string): string {
  const stripped = stripNamespace(permission);
  // Object.hasOwn (not a bare index) so an id that names an inherited member
  // ('constructor', 'toString', '__proto__') falls through to the raw id
  // instead of handing `i18n.t` a prototype member.
  const key = ownKey(TOOL_LABEL_KEYS, stripped) ?? ownKey(PERMISSION_SUBJECT_KEYS, stripped);
  return key ? i18n.t(key) : isolateLtrBidiText(displaySafeText(permission));
}
