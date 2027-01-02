import type {
  GatewayGenerateContentRequest,
  GatewayRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

type ToolSchemaVisit = (name: string, schema: unknown, strict: boolean | null | undefined) => void;

type ToolSchemaTarget = {
  description?: string | null;
  strict?: boolean | null;
};

type ToolSchemaEntry = {
  name: string;
  schema: unknown;
  strict: boolean | null | undefined;
  target: ToolSchemaTarget;
  strictClearing: 'delete' | 'set-false' | 'none';
};

/** Every function declaration of a `generateContent` request, which has no `strict` flag. */
function* generateContentFunctionDeclarations(body: GatewayGenerateContentRequest) {
  if (!Array.isArray(body.tools)) return;
  for (const tool of body.tools) {
    if (!tool || typeof tool !== 'object' || !Array.isArray(tool.functionDeclarations)) continue;
    for (const declaration of tool.functionDeclarations) {
      if (!declaration || typeof declaration !== 'object') continue;
      yield { declaration, schema: declaration.parametersJsonSchema ?? declaration.parameters };
    }
  }
}

/**
 * Calls `visit` with the tool schema entries of `request`, in every request kind. Tools of another
 * type, such as a server tool, and malformed entries are skipped.
 */
function walkToolSchemas(request: GatewayRequest, visit: (entry: ToolSchemaEntry) => void): void {
  switch (request.kind) {
    case 'chat_completions':
      if (!Array.isArray(request.body.tools)) return;
      for (const tool of request.body.tools) {
        if (!tool || typeof tool !== 'object' || tool.type !== 'function') continue;
        const fn = tool.function;
        if (!fn || typeof fn !== 'object') continue;
        visit({
          name: fn.name,
          schema: fn.parameters,
          strict: fn.strict,
          target: fn,
          strictClearing: 'delete',
        });
      }
      return;
    case 'responses':
      if (!Array.isArray(request.body.tools)) return;
      for (const tool of request.body.tools) {
        if (!tool || typeof tool !== 'object' || tool.type !== 'function') continue;
        visit({
          name: tool.name,
          schema: tool.parameters,
          strict: tool.strict,
          target: tool,
          strictClearing: 'set-false',
        });
      }
      return;
    case 'messages':
      if (!Array.isArray(request.body.tools)) return;
      for (const tool of request.body.tools) {
        if (!tool || typeof tool !== 'object' || !('input_schema' in tool)) continue;
        visit({
          name: tool.name,
          schema: tool.input_schema,
          strict: tool.strict,
          target: tool,
          strictClearing: 'delete',
        });
      }
      return;
    case 'generate_content':
      for (const { declaration, schema } of generateContentFunctionDeclarations(request.body)) {
        if (schema !== undefined) {
          visit({
            name: declaration.name ?? '',
            schema,
            strict: undefined,
            target: declaration,
            strictClearing: 'none',
          });
        }
      }
      return;
  }
}

/**
 * Calls `visit` with the name, schema and `strict` flag of every tool of `request` that declares a
 * schema, in every request kind. Tools of another type, such as a server tool, are skipped.
 */
export function forEachToolSchema(request: GatewayRequest, visit: ToolSchemaVisit): void {
  walkToolSchemas(request, ({ name, schema, strict }) => visit(name, schema, strict));
}

/**
 * Appends the constraints `constraints` returns for a tool schema to that tool's description,
 * which is the field the tool's own API kind declares for it.
 */
export function appendToolSchemaConstraints(
  request: GatewayRequest,
  constraints: (
    name: string,
    schema: unknown,
    strict: boolean | null | undefined
  ) => string | undefined
): void {
  const append = (description: string | null | undefined, text: string) =>
    description ? `${description}\n\n${text}` : text;

  walkToolSchemas(request, ({ name, schema, strict, target }) => {
    const text = constraints(name, schema, strict);
    if (text) target.description = append(target.description, text);
  });
}

/**
 * Clear the `strict` flag of every tool whose schema `rewritten` reports it changed, in the way the
 * tool's own API kind expresses the flag being off. `rewritten` mutates the schema and returns
 * whether it changed it; it runs for every tool, including one whose `strict` flag is absent, and
 * only the flag clear is gated on the flag.
 *
 * The arms differ because their SDK types do. A Responses function tool declares `strict` as
 * required, so it is set to `false`, where `null`, `false` and an absent field all mean not strict.
 * Chat Completions and Messages declare it optional, so the field is removed instead.
 */
export function clearRewrittenToolSchemaStrict(
  request: GatewayRequest,
  rewritten: (name: string, schema: unknown, strict: boolean | null | undefined) => boolean
): void {
  walkToolSchemas(request, ({ name, schema, strict, target, strictClearing }) => {
    if (!rewritten(name, schema, strict) || !strict) return;
    if (strictClearing === 'set-false') target.strict = false;
    else if (strictClearing === 'delete') delete target.strict;
  });
}
