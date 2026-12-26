import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { z } from 'zod';

import { toolPartInput } from './tool-part-input';

/** Zod's validation `.catch()` fallback, not a Promise catch. */
function tolerant<T>(schema: z.ZodType<T>, fallback: T): z.ZodType<T> {
  // oxlint-disable-next-line promise/prefer-await-to-then -- zod schema fallback, not a Promise
  return schema.catch(fallback);
}

const optionalString = tolerant(z.string().optional(), undefined);
const optionalNumber = tolerant(z.number().optional(), undefined);

/**
 * Tool input arrives as arbitrary, tool-defined JSON. Each field below is
 * independently tolerant: a wrong-typed or missing value falls back to
 * `undefined` rather than rejecting the whole payload, so valid sibling fields
 * still render.
 */
export const toolInputFieldsSchema = z.object({
  filePath: optionalString,
  path: optionalString,
  offset: optionalNumber,
  limit: optionalNumber,
  command: optionalString,
  description: optionalString,
  pattern: optionalString,
  include: optionalString,
  patchText: optionalString,
  query: optionalString,
  url: optionalString,
  prompt: optionalString,
  suggest: optionalString,
  oldString: optionalString,
  newString: optionalString,
  content: optionalString,
});

export type ToolInputFields = z.infer<typeof toolInputFieldsSchema>;

/** The single tolerant projection of raw tool input fields used by every view. */
export function toolInputFields(part: ToolPart): ToolInputFields {
  return toolInputFieldsSchema.parse(toolPartInput(part));
}
