import { describe, expect, it, vi } from 'vitest';
import {
  SLASH_COMMAND_CATALOG_MAX_HINTS,
  SLASH_COMMAND_CATALOG_MAX_STRING_LENGTH,
} from '@kilocode/app-shared/cloud-agent';
import { commandsAvailableDataSchema } from '@kilocode/cloud-agent-sdk/schemas';
import { handleCommandsAvailable } from './commands-available.js';
import {
  commandsOrDefault,
  SLASH_COMMAND_CATALOG_CEILING_SERIALIZED_BYTES,
  SLASH_COMMAND_CATALOG_MAX_COMMANDS,
} from '../../shared/slash-commands.js';

const silentLogger = { info: () => {}, warn: () => {} };

describe('handleCommandsAvailable', () => {
  it('persists trimmed catalog to DO metadata', async () => {
    const setAvailableCommands = vi.fn().mockResolvedValue(undefined);
    await handleCommandsAvailable(
      {
        commands: [
          { name: 'review', description: 'Review', template: 'BIG_TEMPLATE', hints: [] },
          { name: 'init', hints: ['$ARGUMENTS'], source: 'command' },
        ],
      },
      { setAvailableCommands, logger: silentLogger }
    );

    expect(setAvailableCommands).toHaveBeenCalledTimes(1);
    expect(setAvailableCommands).toHaveBeenCalledWith({
      commands: expect.arrayContaining([
        expect.objectContaining({ name: 'review', description: 'Review', hints: [] }),
        expect.objectContaining({ name: 'init', hints: ['$ARGUMENTS'], source: 'command' }),
        { name: 'compact', description: 'compact the current session context', hints: [] },
      ]),
    });
  });

  it('drops items missing a name without rejecting the whole event', async () => {
    const setAvailableCommands = vi.fn().mockResolvedValue(undefined);
    await handleCommandsAvailable(
      { commands: [{ name: 'ok', hints: [] }, { template: 'no-name' }] },
      { setAvailableCommands, logger: silentLogger }
    );

    expect(setAvailableCommands).toHaveBeenCalledWith({
      commands: expect.arrayContaining([
        expect.objectContaining({ name: 'ok', hints: [] }),
        { name: 'compact', description: 'compact the current session context', hints: [] },
      ]),
    });
  });

  it('keeps a skill-sourced row the wrapper reports for the session', async () => {
    const setAvailableCommands = vi.fn().mockResolvedValue(undefined);
    await handleCommandsAvailable(
      {
        commands: [
          { name: 'review', description: 'Review', source: 'command', hints: [] },
          {
            name: 'kilo-config',
            description: 'Guide for Kilo configuration',
            source: 'skill',
            hints: [],
          },
        ],
      },
      { setAvailableCommands, logger: silentLogger }
    );

    expect(setAvailableCommands).toHaveBeenCalledWith({
      commands: expect.arrayContaining([
        expect.objectContaining({ name: 'kilo-config', source: 'skill' }),
      ]),
    });
  });

  it('warns and skips when commands array is missing', async () => {
    const setAvailableCommands = vi.fn();
    const warn = vi.fn();
    await handleCommandsAvailable(
      { not: 'a catalog' },
      { setAvailableCommands, logger: { info: () => {}, warn } }
    );

    expect(setAvailableCommands).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it('handles undefined data gracefully', async () => {
    const setAvailableCommands = vi.fn();
    await handleCommandsAvailable(undefined, {
      setAvailableCommands,
      logger: { info: () => {}, warn: () => {} },
    });
    expect(setAvailableCommands).not.toHaveBeenCalled();
  });

  it('persists defaults when wrapper reports empty list', async () => {
    const setAvailableCommands = vi.fn().mockResolvedValue(undefined);
    await handleCommandsAvailable({ commands: [] }, { setAvailableCommands, logger: silentLogger });

    expect(setAvailableCommands).toHaveBeenCalledTimes(1);
    expect(setAvailableCommands).toHaveBeenCalledWith({ commands: commandsOrDefault(undefined) });
  });

  it('persists the catalog bound status beside the catalog', async () => {
    const setAvailableCommands = vi.fn().mockResolvedValue(undefined);
    await handleCommandsAvailable(
      {
        commands: [{ name: 'review', hints: [] }],
        catalogStatus: { dropped: 7, overLimit: false },
      },
      { setAvailableCommands, logger: silentLogger }
    );

    expect(setAvailableCommands).toHaveBeenCalledWith({
      commands: expect.arrayContaining([expect.objectContaining({ name: 'review' })]),
      catalogStatus: { dropped: 7, overLimit: false },
    });
  });

  it('drops an invalid bound status without rejecting the catalog', async () => {
    const setAvailableCommands = vi.fn().mockResolvedValue(undefined);
    await handleCommandsAvailable(
      { commands: [{ name: 'review', hints: [] }], catalogStatus: { dropped: 'many' } },
      { setAvailableCommands, logger: silentLogger }
    );

    expect(setAvailableCommands).toHaveBeenCalledWith({
      commands: expect.arrayContaining([expect.objectContaining({ name: 'review' })]),
    });
  });

  it('bounds a catalog the sandbox sends without bounds', async () => {
    const setAvailableCommands = vi.fn().mockResolvedValue(undefined);
    await handleCommandsAvailable(
      {
        commands: [
          { name: 'x'.repeat(SLASH_COMMAND_CATALOG_MAX_STRING_LENGTH + 1), hints: [] },
          ...Array.from({ length: 5_000 }, (_, index) => ({
            name: `skill-${index}`,
            description: 'd'.repeat(100_000),
            source: 'skill',
            hints: Array.from({ length: 1_000 }, () => '$1'),
          })),
        ],
      },
      { setAvailableCommands, logger: silentLogger }
    );

    const [persisted] = setAvailableCommands.mock.calls[0] ?? [];
    expect(new TextEncoder().encode(JSON.stringify(persisted)).byteLength).toBeLessThan(
      SLASH_COMMAND_CATALOG_CEILING_SERIALIZED_BYTES + 1024
    );
    expect(persisted.commands[0]).toMatchObject({ name: 'skill-0' });
    expect(persisted.commands[0].description).toHaveLength(SLASH_COMMAND_CATALOG_MAX_STRING_LENGTH);
    expect(persisted.commands[0].hints).toHaveLength(SLASH_COMMAND_CATALOG_MAX_HINTS);
    expect(persisted.catalogStatus.overLimit).toBe(true);
    expect(persisted.catalogStatus.dropped).toBeGreaterThan(4_000);
  });

  it.each([
    ['command', { dropped: 1, overLimit: false }, SLASH_COMMAND_CATALOG_MAX_COMMANDS],
    ['skill', { dropped: 0, overLimit: true }, SLASH_COMMAND_CATALOG_MAX_COMMANDS + 1],
  ])(
    'counts the appended compact command against a full catalog of %s rows',
    async (source, catalogStatus, count) => {
      const setAvailableCommands = vi.fn().mockResolvedValue(undefined);
      await handleCommandsAvailable(
        {
          commands: Array.from({ length: SLASH_COMMAND_CATALOG_MAX_COMMANDS }, (_, index) => ({
            name: `row-${index}`,
            source,
            hints: [],
          })),
        },
        { setAvailableCommands, logger: silentLogger }
      );

      const [persisted] = setAvailableCommands.mock.calls[0] ?? [];
      expect(persisted.catalogStatus).toEqual(catalogStatus);
      expect(persisted.commands).toHaveLength(count);
      expect(persisted.commands.at(-1)).toMatchObject({ name: 'compact' });
      // The client drops the whole event when the list and its status disagree.
      expect(commandsAvailableDataSchema.safeParse(persisted).success).toBe(true);
    }
  );

  it('reports a row dropped for an oversized identifier', async () => {
    const setAvailableCommands = vi.fn().mockResolvedValue(undefined);
    await handleCommandsAvailable(
      {
        commands: [
          { name: 'review', hints: [] },
          { name: 'x'.repeat(SLASH_COMMAND_CATALOG_MAX_STRING_LENGTH + 1), hints: [] },
        ],
      },
      { setAvailableCommands, logger: silentLogger }
    );
    expect(setAvailableCommands).toHaveBeenCalledWith(
      expect.objectContaining({ catalogStatus: { dropped: 1, overLimit: false } })
    );
  });

  it('persists defaults when all items fail validation', async () => {
    const setAvailableCommands = vi.fn().mockResolvedValue(undefined);
    await handleCommandsAvailable(
      { commands: [{ template: 'no-name' }, null, 42] },
      { setAvailableCommands, logger: silentLogger }
    );

    expect(setAvailableCommands).toHaveBeenCalledTimes(1);
    expect(setAvailableCommands).toHaveBeenCalledWith({ commands: commandsOrDefault(undefined) });
  });
});
