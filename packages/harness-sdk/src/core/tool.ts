import { Context, Data, Duration, Effect, Option } from 'effect';

/**
 * A tool is something the model may ask for, and the code that answers.
 *
 * The package splits a tool in two, and the split is not cosmetic. What the
 * model is told — the name, the description, the schema — sits in front of
 * every message of every request, so it is part of the cached prefix and is
 * frozen for the life of a session, exactly as the system prompt is. What the
 * tool does is a plugin, resolved when the session opens.
 *
 * A session names the tools it offers, in order, and the order is part of the
 * prefix too. The definitions come from the registry rather than from the
 * store: a definition lives in code and ships with the build, where a system
 * prompt is a value a caller made at run time. See AGENTS.md, "A session names
 * its tools; the registry defines them".
 */

/**
 * The JSON Schema of a tool's arguments. Every shape takes one, under a name of
 * its own, and none of them looks inside it.
 *
 * It is stated rather than left as `unknown` so a tool this package ships is
 * checked when it is written. It is not validated at run time: a definition is
 * a caller's own value, not an edge. See AGENTS.md, principle 10.
 */
interface JsonSchema {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, unknown>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
}

/** What the model is told a tool is. Frozen: it sits in the cached prefix. */
interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonSchema;
}

/**
 * What the model asked for.
 *
 * `arguments` is the JSON text the model wrote, not a parsed object. It is text
 * because that is how every shape streams it, because the tool is the only
 * thing that knows what shape it should be, and because a model that writes
 * malformed JSON must be told so rather than crash the session.
 */
interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

/** What goes back to the model, against the call it answers. */
interface ToolResult {
  readonly callId: string;
  readonly body: string;
  /** True when the tool did not do what it was asked. The model reads it and retries. */
  readonly failed: boolean;
}

/**
 * A tool did not do what it was asked.
 *
 * This is not a failed session. The runner turns it into a failed result and
 * hands it to the model, which is the only party that can decide what to do
 * about it. Nothing a tool does fails the stream.
 */
class ToolFailure extends Data.TaggedError('harness/ToolFailure')<{
  readonly cause: unknown;
}> {}

/** A session named a tool that the registry does not hold. */
class ToolMissingError extends Data.TaggedError('harness/ToolMissingError')<{
  readonly tool: string;
}> {}

/**
 * A tool, as the registry holds it.
 *
 * `run` takes no context: a tool comes from a layer, so whatever it needs was
 * provided when that layer was built.
 */
interface Tool {
  readonly definition: ToolDefinition;
  /**
   * How long the model waits for this tool before the call goes to the
   * background. The session's own limit applies when this names none.
   *
   * Zero backgrounds every call to it at once, which is what a tool that waits
   * on a person wants: no model should sit on an open request while somebody
   * reads a question.
   *
   * It bounds the waiting; it does not decide whether there is any. `wait`
   * decides that, and the model's own answer beats both.
   */
  readonly inlineFor?: Duration.Input;
  /**
   * Whether the model waits for this tool, as the model is told by default.
   *
   * The tool knows something the harness cannot. A question the model asked
   * because it cannot go on without the answer is worth waiting for, so
   * `question` says true. A subagent the model handed a task to is not: the
   * whole point of handing it over is to carry on, so `subagent` says false.
   *
   * It reaches the model as the schema's `default`, so a model that says
   * nothing gets what the tool expects and a model that knows better overrides
   * it. Without it the default is read from `inlineFor`: a tool that waits no
   * time at all advertises false, and everything else advertises true.
   */
  readonly wait?: boolean;
  readonly run: (call: ToolCall) => Effect.Effect<string, ToolFailure>;
}

/**
 * Every tool a session may be opened with. It is one service and not one per
 * tool, because a caller assembles the set once and the session picks from it
 * by name.
 */
interface ToolRegistryService {
  readonly tools: readonly Tool[];
}

class ToolRegistry extends Context.Service<ToolRegistry, ToolRegistryService>()(
  'harness/ToolRegistry'
) {}

/** The tool of that name, or nothing. */
const toolNamed = (tools: readonly Tool[], name: string): Option.Option<Tool> =>
  Option.fromNullishOr(tools.find(tool => tool.definition.name === name));

/**
 * The name of the field the model sets to choose whether it waits.
 *
 * It is the harness's field and not the tool's: every tool carries it, no tool
 * author writes it, and the runner takes it off again before the tool ever sees
 * the arguments.
 */
const waitField = 'wait';

/**
 * How long the model waits for a tool that names no deadline of its own, and
 * whose session names none either. Half a minute is long enough for anything
 * that reads a file or asks a server, and short enough that a request is not
 * left open on something slower.
 */
const defaultInlineFor = Duration.seconds(30);

const waitProperty = {
  type: 'boolean',
  description:
    'Whether to wait for this call. False hands you a note saying it is ' +
    'still running, so you can carry on with what does not depend on it, and ' +
    'the result reaches you in a later message. True waits for it. The default ' +
    'is what this tool expects — leave it out unless this call is different.',
};

/**
 * How long the model waits for a tool, given the session fallback and what the
 * model asked for.
 *
 * The model's answer wins in both directions: `false` backgrounds at once, and
 * `true` waits under the session deadline, never the tool's zero. When the model
 * says nothing, the tool's own `wait` decides whether to wait at all, and the
 * deadline is the tool's `inlineFor`, then the session's, then the default.
 */
const waitDurationFor = (tool: Tool, session?: Duration.Input, asked?: boolean): Duration.Input => {
  if ((asked ?? tool.wait) === false) {
    return Duration.zero;
  }
  return asked === true
    ? (session ?? defaultInlineFor)
    : (tool.inlineFor ?? session ?? defaultInlineFor);
};

/**
 * Whether the model waits for this tool when it says nothing.
 *
 * Derived from the same resolver the runtime uses, so the advertised schema
 * default cannot disagree with the deadline a call actually gets.
 */
const waitsFor = (tool: Tool, session?: Duration.Input): boolean =>
  !Duration.isZero(Duration.fromInputUnsafe(waitDurationFor(tool, session)));

/** One tool as the model is told it, with the field the harness adds to all of them. */
const asOffered = (tool: Tool, session?: Duration.Input): ToolDefinition => ({
  ...tool.definition,
  parameters: {
    ...tool.definition.parameters,
    properties: {
      ...tool.definition.parameters.properties,
      [waitField]: { ...waitProperty, default: waitsFor(tool, session) },
    },
  },
});

/**
 * What the model is told about the tools, in the order the session named them.
 *
 * Every one of them gains `wait`, because whether the model waits for a call is
 * the model's decision to make and not the tool author's. What the tool author
 * decided reaches the model as that field's default, so a model that says
 * nothing gets it.
 */
const definitionsOf = (
  tools: readonly Tool[],
  session?: Duration.Input
): readonly ToolDefinition[] => tools.map(tool => asOffered(tool, session));

/**
 * Resolves the names a session was opened with, in that order, against the
 * registry. A name nothing holds fails here, when the session opens, rather
 * than at the first question that happens to want it.
 *
 * A session that names no tool never asks for the registry, so a caller with no
 * tools needs no layer for them.
 *
 * One requested name is a short-circuiting scan, because building a lookup
 * costs more than the scan it replaces. Several names share one reading of the
 * registry and one pass over its tools, so each definition is read at most
 * once.
 */
const resolveTools = (names: readonly string[]): Effect.Effect<readonly Tool[], ToolMissingError> =>
  names.length === 0
    ? Effect.succeed([])
    : Effect.flatMap(Effect.serviceOption(ToolRegistry), registry => {
        const first = names[0] ?? '';
        return Option.match(registry, {
          onNone: () => Effect.fail(new ToolMissingError({ tool: first })),
          onSome: (held): Effect.Effect<readonly Tool[], ToolMissingError> => {
            if (names.length === 1) {
              return Option.match(toolNamed(held.tools, first), {
                onNone: () => Effect.fail(new ToolMissingError({ tool: first })),
                onSome: (tool: Tool) => Effect.succeed([tool]),
              });
            }
            const byName = new Map<string, Tool>();
            for (const tool of held.tools) {
              const { name } = tool.definition;
              if (!byName.has(name)) {
                byName.set(name, tool);
              }
            }
            return Effect.forEach(names, name => {
              const tool = byName.get(name);
              return tool
                ? Effect.succeed(tool)
                : Effect.fail(new ToolMissingError({ tool: name }));
            });
          },
        });
      });

export type { JsonSchema, Tool, ToolCall, ToolDefinition, ToolRegistryService, ToolResult };
export {
  asOffered,
  defaultInlineFor,
  definitionsOf,
  resolveTools,
  ToolFailure,
  ToolMissingError,
  waitDurationFor,
  waitField,
  waitsFor,
  ToolRegistry,
  toolNamed,
};
