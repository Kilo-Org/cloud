import type {
  GatewayGenerateContentRequest,
  GatewayRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';

type ToolSchemaVisit = (name: string, schema: unknown, strict: boolean | null | undefined) => void;

/** Every function declaration of a `generateContent` request, which has no `strict` flag. */
function* generateContentFunctionDeclarations(body: GatewayGenerateContentRequest) {
  if (!Array.isArray(body.tools)) return;
  for (const tool of body.tools) {
    if (!isRecord(tool) || !Array.isArray(tool.functionDeclarations)) continue;
    for (const declaration of tool.functionDeclarations) {
      if (!isRecord(declaration)) continue;
      yield {
        declaration,
        schema: declaration.parametersJsonSchema ?? declaration.parameters,
      };
    }
  }
}

/**
 * Calls `visit` with the name, schema and `strict` flag of every tool of `request` that declares a
 * schema, in every request kind. Tools of another type, such as a server tool, are skipped.
 */
export function forEachToolSchema(request: GatewayRequest, visit: ToolSchemaVisit): void {
  switch (request.kind) {
    case 'chat_completions':
      if (!Array.isArray(request.body.tools)) break;
      for (const tool of request.body.tools) {
        if (!isRecord(tool) || tool.type !== 'function') continue;
        const fn = tool.function;
        if (!isRecord(fn)) continue;
        visit(fn.name as string, fn.parameters, fn.strict as boolean | null | undefined);
      }
      break;
    case 'responses':
      if (!Array.isArray(request.body.tools)) break;
      for (const tool of request.body.tools) {
        if (!isRecord(tool) || tool.type !== 'function') continue;
        visit(tool.name as string, tool.parameters, tool.strict as boolean | null | undefined);
      }
      break;
    case 'messages':
      if (!Array.isArray(request.body.tools)) break;
      for (const tool of request.body.tools) {
        if (!isRecord(tool) || !('input_schema' in tool)) continue;
        visit(tool.name as string, tool.input_schema, tool.strict as boolean | null | undefined);
      }
      break;
    case 'generate_content':
      for (const { declaration, schema } of generateContentFunctionDeclarations(request.body)) {
        if (schema !== undefined) {
          visit(typeof declaration.name === 'string' ? declaration.name : '', schema, undefined);
        }
      }
      break;
  }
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

  switch (request.kind) {
    case 'chat_completions':
      if (!Array.isArray(request.body.tools)) break;
      for (const tool of request.body.tools) {
        if (!isRecord(tool) || tool.type !== 'function') continue;
        const fn = tool.function;
        if (!isRecord(fn)) continue;
        const text = constraints(
          fn.name as string,
          fn.parameters,
          fn.strict as boolean | null | undefined
        );
        if (text) fn.description = append(fn.description as string | null | undefined, text);
      }
      break;
    case 'responses':
      if (!Array.isArray(request.body.tools)) break;
      for (const tool of request.body.tools) {
        if (!isRecord(tool) || tool.type !== 'function') continue;
        const text = constraints(
          tool.name as string,
          tool.parameters,
          tool.strict as boolean | null | undefined
        );
        if (text) {
          tool.description = append(tool.description as string | null | undefined, text);
        }
      }
      break;
    case 'messages':
      if (!Array.isArray(request.body.tools)) break;
      for (const tool of request.body.tools) {
        if (!isRecord(tool) || !('input_schema' in tool)) continue;
        const text = constraints(
          tool.name as string,
          tool.input_schema,
          tool.strict as boolean | null | undefined
        );
        if (text) {
          tool.description = append(tool.description as string | null | undefined, text);
        }
      }
      break;
    case 'generate_content':
      for (const { declaration, schema } of generateContentFunctionDeclarations(request.body)) {
        if (schema === undefined) continue;
        const text = constraints(
          typeof declaration.name === 'string' ? declaration.name : '',
          schema,
          undefined
        );
        if (text) {
          declaration.description = append(
            declaration.description as string | null | undefined,
            text
          );
        }
      }
      break;
  }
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
  switch (request.kind) {
    case 'chat_completions':
      if (!Array.isArray(request.body.tools)) break;
      for (const tool of request.body.tools) {
        if (!isRecord(tool) || tool.type !== 'function') continue;
        const fn = tool.function;
        if (!isRecord(fn)) continue;
        if (
          rewritten(fn.name as string, fn.parameters, fn.strict as boolean | null | undefined) &&
          fn.strict
        ) {
          delete fn.strict;
        }
      }
      break;
    case 'responses':
      if (!Array.isArray(request.body.tools)) break;
      for (const tool of request.body.tools) {
        if (!isRecord(tool) || tool.type !== 'function') continue;
        if (
          rewritten(
            tool.name as string,
            tool.parameters,
            tool.strict as boolean | null | undefined
          ) &&
          tool.strict
        ) {
          tool.strict = false;
        }
      }
      break;
    case 'messages':
      if (!Array.isArray(request.body.tools)) break;
      for (const tool of request.body.tools) {
        if (!isRecord(tool) || !('input_schema' in tool)) continue;
        if (
          rewritten(
            tool.name as string,
            tool.input_schema,
            tool.strict as boolean | null | undefined
          ) &&
          tool.strict
        ) {
          delete tool.strict;
        }
      }
      break;
    case 'generate_content':
      // Gemini has no strict flag; the schema is still rewritten.
      for (const { declaration, schema } of generateContentFunctionDeclarations(request.body)) {
        if (schema !== undefined) {
          rewritten(
            typeof declaration.name === 'string' ? declaration.name : '',
            schema,
            undefined
          );
        }
      }
      break;
  }
}
