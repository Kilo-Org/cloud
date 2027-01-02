import { readFileSync } from 'node:fs';
import { URL, fileURLToPath } from 'node:url';
import {
  parseSync,
  Visitor,
  type ExportAllDeclaration,
  type ExportNamedDeclaration,
  type ImportDeclaration,
  type ImportExpression,
} from 'oxc-parser';
import { describe, expect, it, vi } from 'vitest';
import {
  boundSessionSlashCommandCatalog,
  boundSlashCommandCatalog,
  slashCommandCatalogStatus,
  toSlashCommandInfo,
  commandsOrDefault,
  SLASH_COMMAND_CATALOG_CEILING_COMMANDS,
  SLASH_COMMAND_CATALOG_CEILING_SERIALIZED_BYTES,
  SLASH_COMMAND_CATALOG_MAX_COMMANDS,
  SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES,
  type SlashCommandInfo,
} from './slash-commands.js';
import { DEFAULT_SLASH_COMMANDS } from './default-slash-commands.generated';
import {
  SLASH_COMMAND_CATALOG_MAX_COMMANDS as SHARED_MAX_COMMANDS,
  SLASH_COMMAND_CATALOG_MAX_HINTS as SHARED_MAX_HINTS,
  SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES as SHARED_MAX_BYTES,
  SLASH_COMMAND_CATALOG_MAX_STRING_LENGTH as SHARED_MAX_STRING_LENGTH,
} from '@kilocode/app-shared/cloud-agent';
import {
  REMOTE_COMMAND_CATALOG_MAX_SERIALIZED_BYTES,
  REMOTE_COMMAND_MAX_COMMANDS,
  REMOTE_COMMAND_MAX_HINTS,
  REMOTE_COMMAND_MAX_STRING_LENGTH,
} from '@kilocode/cloud-agent-sdk/schemas';

function runtimeImportSpecifiers(filename: string, source: string): string[] {
  const parsed = parseSync(filename, source);
  expect(parsed.errors, `${filename} parses`).toEqual([]);
  const specifiers: string[] = [];
  const visitor = new Visitor({
    ImportDeclaration(node: ImportDeclaration) {
      if (node.importKind === 'type') return;
      if (
        node.specifiers.length > 0 &&
        node.specifiers.every(
          specifier => specifier.type === 'ImportSpecifier' && specifier.importKind === 'type'
        )
      ) {
        return;
      }
      specifiers.push(node.source.value);
    },
    ExportNamedDeclaration(node: ExportNamedDeclaration) {
      if (!node.source || node.exportKind === 'type') return;
      if (
        node.specifiers.length > 0 &&
        node.specifiers.every(specifier => specifier.exportKind === 'type')
      ) {
        return;
      }
      specifiers.push(node.source.value);
    },
    ExportAllDeclaration(node: ExportAllDeclaration) {
      if (node.exportKind === 'type') return;
      specifiers.push(node.source.value);
    },
    ImportExpression(node: ImportExpression) {
      if (node.source.type === 'Literal' && typeof node.source.value === 'string') {
        specifiers.push(node.source.value);
      }
    },
  });
  visitor.visit(parsed.program);
  return specifiers;
}

describe('slash command catalog bounds', () => {
  it('derives every consumer bound from the shared contract', () => {
    expect(SLASH_COMMAND_CATALOG_MAX_COMMANDS).toBe(SHARED_MAX_COMMANDS);
    expect(SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES).toBe(SHARED_MAX_BYTES);
    expect(REMOTE_COMMAND_MAX_COMMANDS).toBe(SHARED_MAX_COMMANDS);
    expect(REMOTE_COMMAND_MAX_HINTS).toBe(SHARED_MAX_HINTS);
    expect(REMOTE_COMMAND_MAX_STRING_LENGTH).toBe(SHARED_MAX_STRING_LENGTH);
    expect(REMOTE_COMMAND_CATALOG_MAX_SERIALIZED_BYTES).toBe(SHARED_MAX_BYTES);
  });

  it('keeps workspace package imports type-only for the isolated wrapper build', () => {
    for (const name of [
      'slash-commands.ts',
      'default-slash-commands.generated.ts',
      'agent-modes.ts',
      'assistant-failure.ts',
    ]) {
      const file = fileURLToPath(new URL(name, import.meta.url));
      const specifiers = runtimeImportSpecifiers(file, readFileSync(file, 'utf8'));
      expect(
        specifiers.filter(specifier => specifier.startsWith('@kilocode/')),
        name
      ).toEqual([]);
    }
  });
});

describe('toSlashCommandInfo', () => {
  it('strips template and validates required fields', () => {
    const result = toSlashCommandInfo({
      name: 'review',
      description: 'Review the diff',
      template: 'review this: $1',
      hints: ['$1'],
      source: 'command',
    });
    expect(result).toEqual({
      name: 'review',
      description: 'Review the diff',
      hints: ['$1'],
      source: 'command',
    });
    // Make sure template doesn't sneak through.
    expect(result && 'template' in result).toBe(false);
  });

  it('returns null when name is missing', () => {
    expect(toSlashCommandInfo({ template: 'x' })).toBeNull();
  });

  it('returns null for non-objects', () => {
    expect(toSlashCommandInfo(null)).toBeNull();
    expect(toSlashCommandInfo(undefined)).toBeNull();
    expect(toSlashCommandInfo('hi')).toBeNull();
  });

  it('drops invalid source values', () => {
    const result = toSlashCommandInfo({ name: 'foo', source: 'bogus' });
    expect(result?.source).toBeUndefined();
  });

  it('defaults hints to empty array when missing', () => {
    expect(toSlashCommandInfo({ name: 'foo' })?.hints).toEqual([]);
  });

  it('filters non-string hints', () => {
    expect(
      toSlashCommandInfo({ name: 'foo', hints: ['$1', 42, null, '$ARGUMENTS'] })?.hints
    ).toEqual(['$1', '$ARGUMENTS']);
  });
});

describe('commandsOrDefault', () => {
  it('returns live commands with session actions when non-empty', () => {
    const live = [{ name: 'live', hints: [] }];
    expect(commandsOrDefault(live)).toEqual([
      { name: 'live', hints: [] },
      { name: 'compact', description: 'compact the current session context', hints: [] },
    ]);
  });

  it('does not duplicate live session actions', () => {
    const live = [{ name: 'compact', description: 'live compact', hints: [] }];
    expect(commandsOrDefault(live)).toBe(live);
  });

  it('returns defaults for undefined', () => {
    expect(commandsOrDefault(undefined)).toEqual(
      expect.arrayContaining([
        ...DEFAULT_SLASH_COMMANDS,
        { name: 'compact', description: 'compact the current session context', hints: [] },
      ])
    );
  });

  it('returns defaults for null', () => {
    expect(commandsOrDefault(null)).toEqual(commandsOrDefault(undefined));
  });

  it('returns defaults for empty array', () => {
    expect(commandsOrDefault([])).toEqual(commandsOrDefault(undefined));
  });

  it('default commands are non-empty and validate', () => {
    expect(DEFAULT_SLASH_COMMANDS.length).toBeGreaterThan(0);
    for (const cmd of DEFAULT_SLASH_COMMANDS) {
      const validated = toSlashCommandInfo(cmd);
      expect(validated).not.toBeNull();
      expect(validated?.name).toBe(cmd.name);
    }
  });
});

describe('boundSlashCommandCatalog', () => {
  it('returns a catalog inside both bounds untouched', () => {
    const commands: SlashCommandInfo[] = [
      { name: 'review', hints: [] },
      {
        name: 'kilo-config',
        description: 'Guide for Kilo configuration',
        source: 'skill',
        hints: [],
      },
    ];
    expect(boundSlashCommandCatalog(commands)).toEqual({ commands, dropped: 0, overLimit: false });
  });

  it('drops non-skill rows first and never truncates a skill row', () => {
    const skills: SlashCommandInfo[] = Array.from({ length: 3 }, (_, index) => ({
      name: `skill-${index}`,
      source: 'skill',
      hints: [],
    }));
    const commands: SlashCommandInfo[] = [
      ...Array.from({ length: 260 }, (_, index) => ({ name: `cmd-${index}`, hints: [] })),
      ...skills,
    ];

    const result = boundSlashCommandCatalog(commands);

    expect(result.commands).toHaveLength(SLASH_COMMAND_CATALOG_MAX_COMMANDS);
    expect(result.commands.filter(command => command.source === 'skill')).toEqual(skills);
    expect(result.dropped).toBe(commands.length - SLASH_COMMAND_CATALOG_MAX_COMMANDS);
    expect(result.overLimit).toBe(false);
  });

  it('keeps every skill row even when the skill rows alone exceed the count bound', () => {
    const skills: SlashCommandInfo[] = Array.from({ length: 300 }, (_, index) => ({
      name: `skill-${index}`,
      source: 'skill',
      hints: [],
    }));

    const result = boundSlashCommandCatalog(skills);

    expect(result.commands).toEqual(skills);
    expect(result.dropped).toBe(0);
    // The returned catalog is over the count bound, so the caller must report
    // it rather than hide the skills.
    expect(result.overLimit).toBe(true);
  });

  it('keeps every skill row even when the skill rows alone exceed the byte bound', () => {
    const skills: SlashCommandInfo[] = Array.from({ length: 200 }, (_, index) => ({
      name: `skill-${index}`,
      description: 'x'.repeat(3_000),
      source: 'skill',
      hints: [],
    }));

    const result = boundSlashCommandCatalog(skills);

    // A skill row is never truncated: the catalog is reported as-is rather than
    // silently hiding a skill the session offers.
    expect(result.commands).toEqual(skills);
    expect(result.dropped).toBe(0);
    expect(result.overLimit).toBe(true);
  });

  it('trims non-skill rows until the serialized payload fits the byte bound, keeping skills', () => {
    const skill: SlashCommandInfo = { name: 'kilo-config', source: 'skill', hints: [] };
    const commands: SlashCommandInfo[] = [
      skill,
      ...Array.from({ length: 255 }, (_, index) => ({
        name: `cmd-${index}`,
        description: 'x'.repeat(3_000),
        hints: [],
      })),
    ];

    const result = boundSlashCommandCatalog(commands);

    expect(result.commands).toContain(skill);
    expect(result.dropped).toBeGreaterThan(0);
    expect(result.overLimit).toBe(false);
    expect(
      new TextEncoder().encode(JSON.stringify(result.commands)).byteLength
    ).toBeLessThanOrEqual(SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES);
  });

  it('leaves an exact-limit catalog untouched and drops once it exceeds by one byte', () => {
    const encoder = new TextEncoder();
    const catalogBytes = (rows: SlashCommandInfo[]) =>
      encoder.encode(JSON.stringify(rows)).byteLength;
    const skill: SlashCommandInfo = { name: 'skill', source: 'skill', hints: [] };
    const commands: SlashCommandInfo[] = [
      skill,
      { name: 'cmd-0', description: '', hints: [] },
      { name: 'cmd-1', description: '', hints: [] },
    ];
    commands[2]!.description = 'a'.repeat(
      SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES - catalogBytes(commands)
    );
    expect(catalogBytes(commands)).toBe(SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES);

    const exact = boundSlashCommandCatalog(commands);
    expect(exact.commands).toBe(commands);
    expect(exact.dropped).toBe(0);
    expect(exact.overLimit).toBe(false);

    commands[2]!.description += 'a';
    expect(catalogBytes(commands)).toBe(SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES + 1);
    const over = boundSlashCommandCatalog(commands);
    expect(over.commands).toEqual([commands[0], commands[1]]);
    expect(over.dropped).toBe(1);
    expect(over.overLimit).toBe(false);
  });

  it('lands exactly on the byte limit after dropping a trailing row', () => {
    const encoder = new TextEncoder();
    const catalogBytes = (rows: SlashCommandInfo[]) =>
      encoder.encode(JSON.stringify(rows)).byteLength;
    const skill: SlashCommandInfo = { name: 'skill', source: 'skill', hints: [] };
    const first: SlashCommandInfo = { name: 'big', description: '', hints: [] };
    const commands: SlashCommandInfo[] = [skill, first];
    first.description = 'a'.repeat(
      SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES - catalogBytes(commands)
    );
    expect(catalogBytes(commands)).toBe(SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES);
    commands.push({ name: 'tail', description: 'x', hints: [] });
    expect(catalogBytes(commands)).toBeGreaterThan(SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES);

    const result = boundSlashCommandCatalog(commands);

    expect(result.commands).toEqual([skill, first]);
    expect(catalogBytes(result.commands)).toBe(SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES);
    expect(result.dropped).toBe(1);
    expect(result.overLimit).toBe(false);
  });

  it('counts multi-byte UTF-8 and JSON escapes byte-for-byte', () => {
    const encoder = new TextEncoder();
    const catalogBytes = (rows: SlashCommandInfo[]) =>
      encoder.encode(JSON.stringify(rows)).byteLength;
    const skill: SlashCommandInfo = { name: 'skill', source: 'skill', hints: [] };
    const unicode: SlashCommandInfo = {
      name: 'unicode',
      description: 'é€😀"\\\n',
      hints: [],
    };
    const commands: SlashCommandInfo[] = [
      skill,
      unicode,
      { name: 'cmd-1', description: '', hints: [] },
    ];
    commands[2]!.description = 'a'.repeat(
      SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES - catalogBytes(commands)
    );
    expect(catalogBytes(commands)).toBe(SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES);

    const exact = boundSlashCommandCatalog(commands);
    expect(exact.commands).toBe(commands);
    expect(exact.dropped).toBe(0);
    expect(exact.overLimit).toBe(false);

    commands[2]!.description += '😀';
    expect(catalogBytes(commands)).toBe(SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES + 4);
    const over = boundSlashCommandCatalog(commands);
    expect(over.commands).toEqual([skill, unicode]);
    expect(over.dropped).toBe(1);
    expect(over.overLimit).toBe(false);
  });

  it('drops a single oversized non-skill row to an empty catalog', () => {
    const commands: SlashCommandInfo[] = [
      {
        name: 'huge',
        description: 'x'.repeat(SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES),
        hints: [],
      },
    ];

    const result = boundSlashCommandCatalog(commands);

    expect(result.commands).toEqual([]);
    expect(result.dropped).toBe(1);
    expect(result.overLimit).toBe(false);
    expect(new TextEncoder().encode(JSON.stringify(result.commands)).byteLength).toBe(2);
  });

  it('keeps every skill row and reports overLimit when skills alone exceed bounds', () => {
    const skills: SlashCommandInfo[] = Array.from(
      { length: SLASH_COMMAND_CATALOG_MAX_COMMANDS + 5 },
      (_, index) => ({ name: `skill-${index}`, source: 'skill', hints: [] })
    );
    const commands: SlashCommandInfo[] = [
      ...skills,
      {
        name: 'extra',
        description: 'x'.repeat(SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES),
        hints: [],
      },
    ];

    const result = boundSlashCommandCatalog(commands);

    expect(result.commands).toEqual(skills);
    expect(result.dropped).toBe(1);
    expect(result.overLimit).toBe(true);
  });

  it('drops the skill rows past the count ceiling and reports them', () => {
    const skills: SlashCommandInfo[] = Array.from(
      { length: SLASH_COMMAND_CATALOG_CEILING_COMMANDS + 5 },
      (_, index) => ({ name: `skill-${index}`, source: 'skill', hints: [] })
    );

    const result = boundSlashCommandCatalog(skills);

    expect(result.commands).toEqual(skills.slice(0, SLASH_COMMAND_CATALOG_CEILING_COMMANDS));
    expect(result.dropped).toBe(5);
    expect(result.overLimit).toBe(true);
  });

  it('drops the skill rows past the byte ceiling and keeps the ones that fit', () => {
    const huge: SlashCommandInfo = {
      name: 'huge',
      description: 'x'.repeat(SLASH_COMMAND_CATALOG_CEILING_SERIALIZED_BYTES),
      source: 'skill',
      hints: [],
    };
    const small: SlashCommandInfo = { name: 'small', source: 'skill', hints: [] };

    expect(boundSlashCommandCatalog([huge, small])).toEqual({
      commands: [small],
      dropped: 1,
      overLimit: false,
    });
  });

  it('drops non-skill rows when skills alone exceed the byte bound but keeps skills intact', () => {
    const skills: SlashCommandInfo[] = Array.from({ length: 2 }, (_, index) => ({
      name: `skill-${index}`,
      description: 'x'.repeat(300_000),
      source: 'skill',
      hints: [],
    }));
    const commands: SlashCommandInfo[] = [
      { name: 'non-skill', description: 'small', hints: [] },
      ...skills,
    ];

    const result = boundSlashCommandCatalog(commands);

    expect(result.commands).toEqual(skills);
    expect(result.dropped).toBe(1);
    expect(result.overLimit).toBe(true);
  });

  it('skips trailing skill rows while trimming bytes and preserves the original order', () => {
    const sized = (name: string, source?: 'skill'): SlashCommandInfo => ({
      name,
      description: 'x'.repeat(300_000),
      ...(source ? { source } : {}),
      hints: [],
    });
    const first = sized('first');
    const skill = sized('skill', 'skill');
    const middle = sized('middle');
    const trailingSkill = sized('skill-tail', 'skill');
    const commands: SlashCommandInfo[] = [first, skill, middle, trailingSkill];

    const result = boundSlashCommandCatalog(commands);

    expect(result.commands).toEqual([skill, trailingSkill]);
    expect(result.dropped).toBe(2);
    expect(result.overLimit).toBe(true);
  });

  it('serializes each candidate row at most once without re-serializing the full catalog', () => {
    const commands: SlashCommandInfo[] = Array.from({ length: 200 }, (_, index) => ({
      name: `cmd-${index}`,
      description: 'x'.repeat(3_000),
      hints: [],
    }));
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const result = boundSlashCommandCatalog(commands);

      expect(result.dropped).toBeGreaterThan(0);
      expect(result.overLimit).toBe(false);
      expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(commands.length);
      for (const call of stringifySpy.mock.calls) {
        expect(Array.isArray(call[0])).toBe(false);
      }
    } finally {
      stringifySpy.mockRestore();
    }
  });
});

describe('boundSessionSlashCommandCatalog', () => {
  it('appends missing session commands after the bounded input in order', () => {
    const commands: SlashCommandInfo[] = [
      { name: 'review', description: 'Review', hints: [] },
      { name: 'kilo-config', source: 'skill', hints: [] },
    ];

    const result = boundSessionSlashCommandCatalog(commands);

    expect(result.commands).toHaveLength(3);
    expect(result.commands[0]).toBe(commands[0]);
    expect(result.commands[1]).toBe(commands[1]);
    expect(result.commands[2]).toMatchObject({ name: 'compact', hints: [] });
    expect(result.dropped).toBe(0);
    expect(result.overLimit).toBe(false);
  });

  it('returns a catalog that already includes compact untouched', () => {
    const commands: SlashCommandInfo[] = [
      { name: 'review', description: 'Review', hints: [] },
      { name: 'compact', description: 'custom compact', hints: ['$ARGUMENTS'] },
    ];

    const result = boundSessionSlashCommandCatalog(commands);

    expect(result).toEqual({ commands, dropped: 0, overLimit: false });
    expect(result.commands).toBe(commands);
  });

  it('falls back to defaults plus session commands for an empty catalog', () => {
    const result = boundSessionSlashCommandCatalog([]);
    const expected = commandsOrDefault([]);

    expect(result.commands).toEqual(expected);
    expect(result.commands.slice(0, DEFAULT_SLASH_COMMANDS.length)).toEqual(DEFAULT_SLASH_COMMANDS);
    expect(result.commands.at(-1)).toMatchObject({ name: 'compact' });
    expect(result.dropped).toBe(0);
    expect(result.overLimit).toBe(false);
  });

  it('falls back to defaults plus session commands when every input row is dropped', () => {
    const oversized: SlashCommandInfo = {
      name: 'huge',
      description: 'x'.repeat(SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES),
      hints: [],
    };

    const result = boundSessionSlashCommandCatalog([oversized]);

    expect(result.commands).toEqual(commandsOrDefault([]));
    expect(result.dropped).toBe(1);
    expect(result.overLimit).toBe(false);
  });

  it('keeps the appended compact command by dropping a trailing non-skill row at the count bound', () => {
    const commands: SlashCommandInfo[] = Array.from(
      { length: SLASH_COMMAND_CATALOG_MAX_COMMANDS },
      (_, index) => ({ name: `row-${index}`, hints: [] })
    );

    const result = boundSessionSlashCommandCatalog(commands);

    expect(result.commands).toEqual([
      ...commands.slice(0, -1),
      expect.objectContaining({ name: 'compact' }),
    ]);
    expect(result.commands).toHaveLength(SLASH_COMMAND_CATALOG_MAX_COMMANDS);
    expect(result.dropped).toBe(1);
    expect(result.overLimit).toBe(false);
  });

  it('restores the appended compact command and reports overLimit when skills fill the count bound', () => {
    const skills: SlashCommandInfo[] = Array.from(
      { length: SLASH_COMMAND_CATALOG_MAX_COMMANDS },
      (_, index) => ({ name: `skill-${index}`, source: 'skill', hints: [] })
    );

    const result = boundSessionSlashCommandCatalog(skills);

    expect(result.commands).toEqual([...skills, expect.objectContaining({ name: 'compact' })]);
    expect(result.commands).toHaveLength(SLASH_COMMAND_CATALOG_MAX_COMMANDS + 1);
    expect(result.dropped).toBe(0);
    expect(result.overLimit).toBe(true);
  });

  it('serializes each candidate row at most once without re-serializing the full catalog', () => {
    const commands: SlashCommandInfo[] = Array.from({ length: 200 }, (_, index) => ({
      name: `cmd-${index}`,
      description: 'x'.repeat(3_000),
      hints: [],
    }));
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const result = boundSessionSlashCommandCatalog(commands);
      const calls = stringifySpy.mock.calls.map(call => call[0]);

      const serializations = new Map<unknown, number>();
      for (const value of calls) {
        expect(Array.isArray(value)).toBe(false);
        if (value !== null && typeof value === 'object') {
          serializations.set(value, (serializations.get(value) ?? 0) + 1);
        }
      }
      for (const count of serializations.values()) {
        expect(count).toBe(1);
      }
      expect(result.dropped).toBeGreaterThan(0);
      expect(result.overLimit).toBe(false);
    } finally {
      stringifySpy.mockRestore();
    }
  });
});

describe('slashCommandCatalogStatus', () => {
  it('reports nothing for a catalog that fits its bounds', () => {
    expect(
      slashCommandCatalogStatus({ commands: [], dropped: 0, overLimit: false })
    ).toBeUndefined();
  });

  it('reports dropped rows', () => {
    expect(slashCommandCatalogStatus({ commands: [], dropped: 3, overLimit: false })).toEqual({
      dropped: 3,
      overLimit: false,
    });
  });

  it('reports an over-limit catalog that dropped nothing', () => {
    expect(slashCommandCatalogStatus({ commands: [], dropped: 0, overLimit: true })).toEqual({
      dropped: 0,
      overLimit: true,
    });
  });
});
