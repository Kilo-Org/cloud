import { type ToolPart } from '@kilocode/cloud-agent-sdk';

const NO_INPUT: Readonly<Record<string, unknown>> = {};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || value === undefined) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * The arguments a tool part carries. The part arrives over the wire and its type
 * is a claim, so an input that is missing or not an object reads as no arguments
 * instead of throwing inside the transcript's render.
 */
export function toolPartInput(part: ToolPart): Readonly<Record<string, unknown>> {
  const { input } = part.state;
  return isPlainRecord(input) ? input : NO_INPUT;
}

/** `part` with arguments a reader outside this app can walk; itself when they already are. */
export function withToolPartInput(part: ToolPart): ToolPart {
  const input = toolPartInput(part);
  return input === part.state.input ? part : { ...part, state: { ...part.state, input } };
}
