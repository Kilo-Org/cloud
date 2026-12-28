import { afterEach, describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';

import { permissionToolLabel } from './permission-tool-label';
import { PERMISSION_SUBJECT_KEYS, TOOL_LABEL_KEYS } from './tool-label-keys';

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

/** A raw id as the label prints it: in a left-to-right run of its own. */
const isolated = (id: string) => `\u2066${id}\u2069`;

describe('permissionToolLabel', () => {
  it.each(KNOWN_SUBJECTS)('names the %s permission for the allow sentence', async (id, label) => {
    await i18n.changeLanguage('en');
    expect(permissionToolLabel(id)).toBe(label);
  });

  it('isolates an unknown id instead of capitalizing it', () => {
    expect(permissionToolLabel('some_future_tool')).toBe(isolated('some_future_tool'));
    // A config-only id the CLI never asks about stays a raw fallback.
    expect(permissionToolLabel('markdown_source')).toBe(isolated('markdown_source'));
  });

  it('spells out the characters of an unknown id that draw nothing', () => {
    expect(permissionToolLabel('read\u202E\nonly')).toBe(isolated(String.raw`read\u202e\nonly`));
  });

  it('returns an id that names an inherited member unchanged', () => {
    // A bare object-literal index would hit `Object.prototype` here and hand
    // `i18n.t` a function instead of the fallback.
    expect(permissionToolLabel('constructor')).toBe(isolated('constructor'));
    expect(permissionToolLabel('toString')).toBe(isolated('toString'));
    expect(permissionToolLabel('hasOwnProperty')).toBe(isolated('hasOwnProperty'));
    expect(permissionToolLabel('__proto__')).toBe(isolated('__proto__'));
  });

  it('strips a tool namespace prefix before the lookup', async () => {
    await i18n.changeLanguage('en');
    expect(permissionToolLabel('file_write')).toBe('write');
    expect(permissionToolLabel('bash_read')).toBe('read');
    // Nothing known behind the prefix: fall back to the original raw id.
    expect(permissionToolLabel('file_frobnicate')).toBe(isolated('file_frobnicate'));
  });

  it('names every canonical tool through the shared label keys', async () => {
    await i18n.changeLanguage('en');
    for (const [id, key] of Object.entries(TOOL_LABEL_KEYS)) {
      expect(permissionToolLabel(id)).toBe(i18n.t(key));
    }
  });

  it('names every permission-only subject through the shared subject keys', async () => {
    await i18n.changeLanguage('en');
    for (const [id, key] of Object.entries(PERMISSION_SUBJECT_KEYS)) {
      expect(permissionToolLabel(id)).toBe(i18n.t(key));
    }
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
