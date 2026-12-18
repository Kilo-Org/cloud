import { Effect, Layer } from 'effect';
import { expect, it } from 'vitest';
import { resolveTools, type Tool, ToolMissingError, ToolRegistry } from './tool.js';

/**
 * The tools a session offers are resolved when it opens, not when a question
 * happens to want one. A name nothing holds is a session that would send a
 * prefix promising a tool it cannot run, and the model would call it.
 */

const named = (name: string): Tool => ({
  definition: { name, description: name, parameters: { type: 'object', properties: {} } },
  run: () => Effect.succeed('done'),
});

const registry = (...tools: readonly Tool[]) => Layer.succeed(ToolRegistry, { tools });

const resolve = (names: readonly string[], ...tools: readonly Tool[]) =>
  Effect.runPromise(Effect.result(Effect.provide(resolveTools(names), registry(...tools))));

it('resolves the names in the order the session asked for them', async () => {
  const resolved = await resolve(['b', 'a'], named('a'), named('b'));

  /* The order is the order of the prefix, not the order of the registry. */
  expect(resolved._tag === 'Success' && resolved.success.map(tool => tool.definition.name)).toEqual(
    ['b', 'a']
  );
});

it('refuses to open a session naming a tool nothing holds', async () => {
  const resolved = await resolve(['a', 'missing'], named('a'));

  expect(resolved._tag === 'Failure' && resolved.failure).toBeInstanceOf(ToolMissingError);
});

it('asks for no registry when the session names no tool', async () => {
  /* No layer at all, which is what a caller with no tools provides. */
  const resolved = await Effect.runPromise(resolveTools([]));

  expect(resolved).toEqual([]);
});

it('fails naming the first requested tool when no registry is provided', async () => {
  const resolved = await Effect.runPromise(Effect.result(resolveTools(['first', 'second'])));

  expect(resolved._tag === 'Failure' && resolved.failure).toBeInstanceOf(ToolMissingError);
  expect(resolved._tag === 'Failure' && resolved.failure.tool).toBe('first');
});

it('fails naming the first requested tool nothing holds', async () => {
  const resolved = await resolve(['b', 'missing', 'also-missing'], named('a'), named('b'));

  expect(resolved._tag === 'Failure' && resolved.failure).toBeInstanceOf(ToolMissingError);
  expect(resolved._tag === 'Failure' && resolved.failure.tool).toBe('missing');
});

it('resolves duplicate requested names and preserves registry order for duplicate definitions', async () => {
  const first = named('a');
  const second = { ...named('a'), run: () => Effect.succeed('second') };
  const resolved = await resolve(['a', 'b', 'a'], first, second, named('b'));

  expect(resolved._tag).toBe('Success');
  if (resolved._tag === 'Success') {
    expect(resolved.success[0]).toBe(first);
    expect(resolved.success[2]).toBe(first);
    expect(resolved.success[1]?.definition.name).toBe('b');
  }
});

const counted = (...toolNames: string[]) => {
  const reads = { registryReads: 0, definitionNameReads: 0 };
  const tools: Tool[] = toolNames.map((toolName): Tool => ({
    definition: {
      get name() {
        reads.definitionNameReads += 1;
        return toolName;
      },
      description: toolName,
      parameters: { type: 'object', properties: {} },
    },
    run: () => Effect.succeed('done'),
  }));
  const layer = Layer.succeed(ToolRegistry, {
    get tools() {
      reads.registryReads += 1;
      return tools;
    },
  });
  return { layer, reads, tools };
};

it('reads the registry once and each tool name once for many requested names', async () => {
  const { layer, reads, tools } = counted('a', 'b', 'c', 'd');

  const resolved = await Effect.runPromise(
    Effect.result(Effect.provide(resolveTools(['d', 'c', 'b', 'a', 'd']), layer))
  );

  expect(resolved._tag).toBe('Success');
  expect(reads.registryReads).toBe(1);
  expect(reads.definitionNameReads).toBeLessThanOrEqual(tools.length);
});

it('stops at the matching tool for a single requested name', async () => {
  const { layer, reads } = counted('a', 'b', 'c', 'd');

  const resolved = await Effect.runPromise(
    Effect.result(Effect.provide(resolveTools(['a']), layer))
  );

  expect(resolved._tag).toBe('Success');
  expect(reads.registryReads).toBe(1);
  expect(reads.definitionNameReads).toBe(1);
});

it('stops at the matching tool in the middle for a single requested name', async () => {
  const { layer, reads } = counted('a', 'b', 'c', 'd');

  const resolved = await Effect.runPromise(
    Effect.result(Effect.provide(resolveTools(['b']), layer))
  );

  expect(resolved._tag).toBe('Success');
  expect(reads.registryReads).toBe(1);
  expect(reads.definitionNameReads).toBe(2);
});

it('fails a single requested name nothing holds after scanning the registry once', async () => {
  const { layer, reads } = counted('a', 'b');

  const resolved = await Effect.runPromise(
    Effect.result(Effect.provide(resolveTools(['missing']), layer))
  );

  expect(resolved._tag).toBe('Failure');
  expect(resolved._tag === 'Failure' && resolved.failure.tool).toBe('missing');
  expect(reads.registryReads).toBe(1);
  expect(reads.definitionNameReads).toBe(2);
});
