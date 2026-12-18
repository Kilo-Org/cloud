import { Duration, Effect, Layer, Stream } from 'effect';
import { assert } from 'typia';
import { expect, it } from 'vitest';
import { completionsWire } from '../plugins/gateway/wire/completions.js';
import { messagesWire } from '../plugins/gateway/wire/messages.js';
import { responsesWire } from '../plugins/gateway/wire/responses.js';
import type { ModelRequest } from './model.js';
import { type Tool, ToolRegistry } from './tool.js';
import { catalogWindowed, options, runWith } from './session-fixture.js';

/**
 * A summary request must carry the session's frozen tools so the cached prefix
 * stays byte-identical from the first call of a session to the largest one.
 */

const window = 1000;

/** A call that fills the window, so the next question compacts first. */
const full = { deltas: ['answered'], usage: { inputTokens: 900, cacheReadTokens: 0 } };
/** A call that does not. */
const roomy = { deltas: ['answered'], usage: { inputTokens: 10, cacheReadTokens: 0 } };

const registry = (...tools: readonly Tool[]) => Layer.succeed(ToolRegistry, { tools });

const namedTool = (name: string, extra?: Partial<Tool>): Tool => ({
  definition: { name, description: `${name} tool`, parameters: { type: 'object', properties: {} } },
  run: () => Effect.succeed('ok'),
  ...extra,
});

const questionTool = namedTool('question', { inlineFor: Duration.zero });
const taskTool = namedTool('task');

const optionsWith = (names: readonly string[]) => ({ ...options, tools: names });

const waitDefaultsOf = (request: ModelRequest | undefined): readonly unknown[] =>
  (request?.tools ?? []).map(tool => {
    const { wait } = tool.parameters.properties;
    return typeof wait === 'object' && wait !== null && 'default' in wait
      ? wait.default
      : undefined;
  });

it('asks the summariser with the frozen session tools in order and with their wait defaults', async () => {
  const { calls } = await runWith({
    replies: [full, { deltas: ['the notes'] }, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    options: optionsWith(['task', 'question']),
    tools: registry(taskTool, questionTool),
    use: session =>
      Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
  });

  expect(calls).toHaveLength(3);
  expect(calls[1]?.tools).toEqual(calls[0]?.tools);
  expect(calls[1]?.tools?.map(tool => tool.name)).toEqual(['task', 'question']);
  expect(waitDefaultsOf(calls[1])).toEqual([true, false]);
});

it('asks an explicit summary with the frozen session tools too', async () => {
  const { calls } = await runWith({
    replies: [roomy, { deltas: ['the notes'] }, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    options: optionsWith(['task', 'question']),
    tools: registry(taskTool, questionTool),
    use: session =>
      Effect.andThen(
        Effect.andThen(Stream.runDrain(session.ask('one')), session.compact),
        Stream.runDrain(session.ask('two'))
      ),
  });

  expect(calls).toHaveLength(3);
  expect(calls[1]?.tools).toEqual(calls[0]?.tools);
});

it('omits tools from the summary when the session offers none', async () => {
  const { calls } = await runWith({
    replies: [full, { deltas: ['the notes'] }, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    use: session =>
      Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
  });

  expect(calls).toHaveLength(3);
  expect('tools' in (calls[1] ?? {})).toBeFalsy();
});

const prefixOf = (request: ModelRequest | undefined): unknown => {
  if (request === undefined) {
    return undefined;
  }
  const messages = assert<{ system: unknown; tools: unknown }>(messagesWire.toBody(request));
  const completions = assert<{
    messages: readonly { role: string }[];
    tools: unknown;
  }>(completionsWire.toBody(request));
  const responses = assert<{ instructions: unknown; tools: unknown }>(
    responsesWire.toBody(request)
  );
  return {
    messages: { system: messages.system, tools: messages.tools },
    chat_completions: { system: completions.messages[0], tools: completions.tools },
    responses: { system: responses.instructions, tools: responses.tools },
  };
};

it('keeps tools and the system prefix byte-identical across all wire shapes', async () => {
  const { calls } = await runWith({
    replies: [full, { deltas: ['the notes'] }, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    options: optionsWith(['task', 'question']),
    tools: registry(taskTool, questionTool),
    use: session =>
      Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
  });

  expect(prefixOf(calls[1])).toEqual(prefixOf(calls[0]));
});
