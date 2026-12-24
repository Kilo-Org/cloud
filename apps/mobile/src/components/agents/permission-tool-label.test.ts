import { afterEach, describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';

import { permissionToolLabel } from './permission-tool-label';

afterEach(async () => {
  await i18n.changeLanguage('en');
});

/** Every permission id a CLI can put in a request, with its English subject. */
const KNOWN_SUBJECTS = [
  ['read', 'read'],
  ['edit', 'edit'],
  ['write', 'write'],
  ['bash', 'bash'],
  ['glob', 'glob'],
  ['grep', 'grep'],
  ['list', 'list'],
  ['patch', 'patch'],
  ['apply_patch', 'patch'],
  ['task', 'task'],
  ['webfetch', 'fetching a web page'],
  ['websearch', 'searching online'],
  ['codesearch', 'searching code'],
  ['todoread', 'todo list'],
  ['todowrite', 'todo list'],
  ['skill', 'skill loading'],
  ['lsp', 'language server access'],
  ['browser_open', 'browser access'],
  ['notebook_read', 'notebook access'],
  ['notebook_edit', 'notebook access'],
  ['notebook_execute', 'notebook access'],
  ['board_read', 'board access'],
  ['board_post', 'board access'],
  ['question', 'asking you questions'],
  ['suggest', 'suggestions'],
  ['recall', 'memory recall'],
  ['repo_clone', 'repository cloning'],
  ['repo_overview', 'repository overview'],
  ['semantic_search', 'semantic search'],
  ['external_directory', 'access to an external directory'],
  ['doom_loop', 'repeated tool calls'],
  ['agent_manager', 'agent management'],
  ['sandbox_escalation', 'host access'],
] as const;

describe('permissionToolLabel', () => {
  it.each(KNOWN_SUBJECTS)('names the %s permission for the allow sentence', async (id, label) => {
    await i18n.changeLanguage('en');
    expect(permissionToolLabel(id)).toBe(label);
  });

  it('returns an unknown id isolated without control characters', () => {
    expect(permissionToolLabel('some_future_tool')).toBe('\u2066some_future_tool\u2069');
    // A config-only id the CLI never asks about stays a raw fallback.
    expect(permissionToolLabel('markdown_source')).toBe('\u2066markdown_source\u2069');
  });

  it('returns an id that names an inherited member unchanged', () => {
    // A bare object-literal index would hit `Object.prototype` here and hand
    // `i18n.t` a function instead of the fallback.
    expect(permissionToolLabel('constructor')).toBe('\u2066constructor\u2069');
    expect(permissionToolLabel('toString')).toBe('\u2066toString\u2069');
    expect(permissionToolLabel('hasOwnProperty')).toBe('\u2066hasOwnProperty\u2069');
    expect(permissionToolLabel('__proto__')).toBe('\u2066__proto__\u2069');
  });

  it('strips a tool namespace prefix before the lookup', async () => {
    await i18n.changeLanguage('en');
    expect(permissionToolLabel('file_write')).toBe('write');
    expect(permissionToolLabel('bash_read')).toBe('read');
    // Nothing known behind the prefix: fall back to the original raw id.
    expect(permissionToolLabel('file_frobnicate')).toBe('\u2066file_frobnicate\u2069');
  });

  it('escapes control and bidi characters in an unknown id', () => {
    expect(permissionToolLabel('custom\u202Etool\u200B')).toBe(
      '\u2066custom\\u202etool\\u200b\u2069'
    );
  });

  it('renders the Serbian names the permission sentence needs', async () => {
    await i18n.changeLanguage('sr');
    expect(permissionToolLabel('bash')).toBe('bash');
    expect(permissionToolLabel('read')).toBe('čitanje');
    expect(permissionToolLabel('read')).not.toBe('Read');
    // The reported subject is translated, never the machine id.
    expect(permissionToolLabel('external_directory')).not.toBe('external_directory');
  });
});
