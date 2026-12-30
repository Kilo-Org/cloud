import { type ToolPart } from '@kilocode/cloud-agent-sdk';

const NO_INPUT: Readonly<Record<string, unknown>> = {};

type ToolInputFields = {
  filePath?: string;
  path?: string;
  offset?: number;
  limit?: number;
  command?: string;
  description?: string;
  pattern?: string;
  include?: string;
  patchText?: string;
  query?: string;
  url?: string;
  prompt?: string;
  suggest?: string;
  oldString?: string;
  newString?: string;
  content?: string;
};

function readInput(part: ToolPart): Readonly<Record<string, unknown>> {
  const input: unknown = part.state.input;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- tool input arrives as arbitrary decoded JSON; no static shape to narrow against
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? (input as Readonly<Record<string, unknown>>)
    : NO_INPUT;
}

function stringField(value: unknown): string | undefined {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- each decoded JSON field is independently validated as a plain string
  return typeof value === 'string' ? value : undefined;
}

function numberField(value: unknown): number | undefined {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- each decoded JSON field is independently validated as a finite number
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Tool input arrives as arbitrary, tool-defined JSON. Each field below is
 * independently tolerant: a wrong-typed or missing value falls back to
 * `undefined` rather than rejecting the whole payload, so valid sibling fields
 * still render.
 */
export function toolInputFields(part: ToolPart): ToolInputFields {
  const input = readInput(part);
  return {
    filePath: stringField(input.filePath),
    path: stringField(input.path),
    offset: numberField(input.offset),
    limit: numberField(input.limit),
    command: stringField(input.command),
    description: stringField(input.description),
    pattern: stringField(input.pattern),
    include: stringField(input.include),
    patchText: stringField(input.patchText),
    query: stringField(input.query),
    url: stringField(input.url),
    prompt: stringField(input.prompt),
    suggest: stringField(input.suggest),
    oldString: stringField(input.oldString),
    newString: stringField(input.newString),
    content: stringField(input.content),
  };
}
